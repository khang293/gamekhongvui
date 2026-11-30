// Xem chung qua phòng online: máy chủ phòng chạy WatchRoom và gửi trạng thái cho mọi người.
import { WatchRoom, videoId, cleanTitle, MAX_PEOPLE, MAX_QUEUE, type WatchState } from './watchGame';
import { RoomHost, RoomClient, makeCode, normCode, sanitizeName, realClock, type Clock, type RejectReason, type JoinInfo } from './net/room';
import { TransportError, type Transport } from './net/transport';
import { cleanRtc, type Rtc } from './net/voice';

const RESYNC_MS = 10000; // gửi lại vị trí định kỳ để các máy không lệch dần

export class WatchNetHost {
  app: WatchRoom;
  room: RoomHost;
  closed = false;
  private stopTick: (() => void) | null = null;
  private constructor(tr: Transport, private clock: Clock, hostName: string, code: string, private onState: (s: WatchState) => void, private onRtc: (m: Rtc) => void) {
    this.app = new WatchRoom(() => this.publish(), clock, code);
    this.room = new RoomHost(tr, {
      canJoin: () => 'ok',
      limit: () => MAX_PEOPLE,
      keepSeat: () => false,
      onJoin: (m) => this.app.join(m.slot, m.name),
      onOnline: (m, on) => { if (!m.local && !on) this.room.removeMember(m, 'left'); },
      onLeave: (m) => this.app.leave(m.slot),
      onIntent: (m, p) => { this.intent(m.slot, p); },
    }, { code, hostName, clock, maxSlots: MAX_PEOPLE });
  }
  static async create(makeTransport: () => Transport, hostName: string, onState: (s: WatchState) => void, onRtc: (m: Rtc) => void, clock: Clock = realClock): Promise<WatchNetHost> {
    let lastErr: unknown = null;
    for (let i = 0; i < 6; i++) {
      const tr = makeTransport();
      const h = new WatchNetHost(tr, clock, hostName, makeCode(), onState, onRtc);
      try {
        await h.room.open();
        h.app.join(0, h.room.host.name);
        h.stopTick = clock.every(() => { if (h.app.playing && h.room.members.length > 1) h.publish(); }, RESYNC_MS);
        return h;
      } catch (e) {
        lastErr = e; try { tr.close(); } catch {}
        if (!(e instanceof TransportError && e.code === 'unavailable-id')) break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('create-failed');
  }
  publish() {
    if (this.closed || !this.room) return;
    for (const m of this.room.members) {
      if (m.local) this.onState(this.app.stateFor(m.slot));
      else if (m.online) this.room.send(m, this.app.stateFor(m.slot));
    }
  }
  send(p: unknown) { return this.intent(0, p); }
  /** Chủ phòng mời một người ra (khách không gửi được lệnh này). */
  kick(slot: number) {
    const m = this.room.members.find((x) => x.slot === slot && !x.local);
    if (m) this.room.removeMember(m, 'kicked');
  }
  /** Lời bắt tay thoại thì chuyển hộ giữa hai người đang bật thoại, còn lại là lệnh điều khiển. */
  private intent(from: number, p: any): boolean {
    if (p?.type !== 'rtc') return this.app.intent(from, p);
    const msg = cleanRtc(p);
    const a = this.app.people.find((x) => x.slot === from), b = this.app.people.find((x) => x.slot === p.peer);
    if (!msg || !a || !b || a === b || a.voice !== msg.v || b.voice !== msg.to) return false;
    const m = this.room.members.find((x) => x.slot === b.slot);
    if (!m) return false;
    const out: Rtc = { from, ...msg };
    if (m.local) this.onRtc(out); else this.room.send(m, { game: 'wt', k: 'rtc', ...out });
    return true;
  }
  close() { if (this.closed) return; this.closed = true; this.stopTick?.(); this.room.close('hostLeft'); }
}

// ---------- khách ----------
const int = (v: unknown, lo = 0, hi = 1e9) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

/** Không tin dữ liệu từ máy chủ phòng: kiểm tra kiểu mọi thứ sẽ đưa lên trang hay đưa cho trình phát. */
export function validState(s: any): WatchState | null {
  if (!s || typeof s !== 'object' || s.game !== 'wt' || s.k !== 'st') return null;
  if (!int(s.seq) || !int(s.mySlot, 0, MAX_PEOPLE - 1) || !int(s.cur) || typeof s.pos !== 'number' || !Number.isFinite(s.pos) || s.pos < 0) return null;
  if (!Array.isArray(s.people) || s.people.length > MAX_PEOPLE || !Array.isArray(s.queue) || s.queue.length > MAX_QUEUE) return null;
  if (!s.people.every((p: any) => p && int(p.slot, 0, MAX_PEOPLE - 1))) return null;
  if (!s.queue.every((t: any) => t && int(t.key, 1) && videoId(t.vid) === t.vid)) return null;
  return {
    game: 'wt', k: 'st', seq: s.seq, code: normCode(String(s.code || '')), mySlot: s.mySlot,
    people: s.people.map((p: any) => ({ slot: p.slot, name: sanitizeName(p.name), voice: int(p.voice) ? p.voice : 0 })),
    queue: s.queue.map((t: any) => ({ key: t.key, vid: t.vid, title: cleanTitle(t.title), by: sanitizeName(t.by) })),
    cur: s.cur, playing: !!s.playing, pos: s.pos, by: s.by ? sanitizeName(s.by) : '',
  };
}

export class WatchNetClient {
  rc: RoomClient;
  private seq = -1;
  info: JoinInfo | null = null;
  constructor(factory: () => Transport, hooks: { onState(s: WatchState): void; onRtc(m: Rtc): void; onStatus(st: 'online' | 'lost'): void; onClosed(r: RejectReason): void }, clock: Clock = realClock) {
    this.rc = new RoomClient(factory, {
      onGame: (p) => {
        if (!p || p.game !== 'wt') { this.rc.leave(); hooks.onClosed('badmsg'); return; }
        if (p.k === 'rtc') {
          const m = cleanRtc(p);
          if (m && int(p.from, 0, MAX_PEOPLE - 1)) hooks.onRtc({ from: p.from, ...m });
          return;
        }
        const s = validState(p);
        if (!s || s.seq < this.seq) return;
        this.seq = s.seq; hooks.onState(s);
      },
      onStatus: (st) => { if (st === 'online') this.seq = -1; hooks.onStatus(st); },
      onClosed: (r) => hooks.onClosed(r),
    }, clock);
  }
  async join(code: string, name: string, token = ''): Promise<JoinInfo> {
    this.info = await this.rc.join(normCode(code), name, token);
    return this.info;
  }
  send(p: unknown) { this.rc.send(p); }
  leave() { this.rc.leave(); }
}
