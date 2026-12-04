// Xem chung qua phòng online: máy chủ phòng chạy WatchRoom và gửi trạng thái cho mọi người.
import { WatchRoom, videoId, cleanTitle, MAX_PEOPLE, MAX_QUEUE, type WatchState, type WatchDump } from './watchGame';
import { RoomHost, RoomClient, cleanDump, validCode, makeCode, normCode, sanitizeName, realClock, type Clock, type RejectReason, type JoinInfo, type Member, type RoomDump } from './net/room';
import { TransportError, type Transport } from './net/transport';
import { cleanRtc, type Rtc } from './net/voice';

const RESYNC_MS = 10000; // gửi lại vị trí định kỳ để các máy không lệch dần
const PART_CHARS = 6000; // gói trao chủ phòng được cắt nhỏ để vừa một tin nhắn
const MAX_PARTS = 600;
const ACK_MS = 12000;

/** Gói người nhận chủ phòng cần có. */
export interface Handover { code: string; room: RoomDump; app: WatchDump; at: number }

export class WatchNetHost {
  app: WatchRoom;
  room: RoomHost;
  closed = false;
  private stopTick: (() => void) | null = null;
  private giving: { slot: number; id: string; done: (ok: boolean) => void } | null = null;
  private constructor(tr: Transport, private clock: Clock, hostName: string, code: string, private onState: (s: WatchState) => void, private onRtc: (m: Rtc) => void, restore?: RoomDump) {
    this.app = new WatchRoom(() => this.publish(), clock, code);
    this.room = new RoomHost(tr, {
      canJoin: () => 'ok',
      limit: () => MAX_PEOPLE,
      keepSeat: () => false,
      onJoin: (m) => this.app.join(m.slot, m.name),
      onOnline: (m, on) => { if (!m.local && !on) this.room.removeMember(m, 'left'); },
      onLeave: (m) => this.app.leave(m.slot),
      onIntent: (m, p) => { this.intent(m.slot, p); },
    }, { code, hostName, clock, maxSlots: MAX_PEOPLE, restore });
  }
  private startTick() { this.stopTick = this.clock.every(() => { if (this.app.playing && this.room.members.length > 1) this.publish(); }, RESYNC_MS); }
  static async create(makeTransport: () => Transport, hostName: string, onState: (s: WatchState) => void, onRtc: (m: Rtc) => void, clock: Clock = realClock): Promise<WatchNetHost> {
    let lastErr: unknown = null;
    for (let i = 0; i < 6; i++) {
      const tr = makeTransport();
      const h = new WatchNetHost(tr, clock, hostName, makeCode(), onState, onRtc);
      try {
        await h.room.open();
        h.app.join(0, h.room.host.name);
        h.startTick();
        return h;
      } catch (e) {
        lastErr = e; try { tr.close(); } catch {}
        if (!(e instanceof TransportError && e.code === 'unavailable-id')) break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('create-failed');
  }
  /** Nhận chủ phòng: mở đúng mã cũ (chờ máy cũ nhả ra) rồi dựng lại phòng. */
  static async takeover(makeTransport: () => Transport, h: Handover, onState: (s: WatchState) => void, onRtc: (m: Rtc) => void, clock: Clock = realClock, retryMs = 1000): Promise<WatchNetHost> {
    let lastErr: unknown = null;
    for (let i = 0; i < 20; i++) {
      const tr = makeTransport();
      const host = new WatchNetHost(tr, clock, '', h.code, onState, onRtc, h.room);
      try {
        await host.room.open();
        host.closed = true; // dựng lại xong mới gửi, kẻo trang thấy danh sách trống rồi tắt nhạc
        host.app.load(h.app, (clock.now() - h.at) / 1000);
        for (const m of host.room.members) host.app.join(m.slot, m.name);
        host.closed = false;
        host.startTick();
        host.publish();
        return host;
      } catch (e) {
        lastErr = e; try { tr.close(); } catch {}
        await new Promise<void>((done) => clock.after(done, retryMs));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('takeover-failed');
  }
  /**
   * Trao chủ phòng cho người ở ghế slot. Trả null nếu không trao được (mọi thứ giữ nguyên),
   * còn được thì trả mã nối lại để máy này vào lại phòng như khách.
   */
  async handover(slot: number): Promise<{ code: string; token: string; name: string } | null> {
    const to: Member | undefined = this.room.members.find((m) => m.slot === slot && !m.local && m.online);
    if (!to || this.giving || this.closed) return null;
    const me = this.room.host;
    const data = JSON.stringify({ code: this.room.code, room: this.room.dumpFor(to), app: this.app.dump() });
    const id = String(Math.floor(Math.random() * 1e9)), n = Math.ceil(data.length / PART_CHARS);
    if (n > MAX_PARTS) return null;
    const ok = await new Promise<boolean>((done) => {
      const cancel = this.clock.after(() => done(false), ACK_MS);
      this.giving = { slot, id, done: (v) => { cancel(); done(v); } };
      for (let i = 0; i < n; i++) this.room.send(to, { game: 'wt', k: 'take', id, i, n, part: data.slice(i * PART_CHARS, (i + 1) * PART_CHARS) });
    });
    this.giving = null;
    if (!ok || this.closed || !to.online) return null;
    this.closed = true; this.stopTick?.();
    this.room.moveAway(to);
    return { code: this.room.code, token: me.token, name: me.name };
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
    if (p?.type === 'took') {
      if (this.giving && from === this.giving.slot && p.id === this.giving.id) this.giving.done(true);
      return true;
    }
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
  private take: { id: string; parts: string[]; got: number } | null = null;
  private taken: Handover | null = null;
  constructor(factory: () => Transport, hooks: { onState(s: WatchState): void; onRtc(m: Rtc): void; onStatus(st: 'online' | 'lost'): void; onClosed(r: RejectReason): void; onTakeover?(h: Handover): void; onNewHost?(): void }, clock: Clock = realClock) {
    this.rc = new RoomClient(factory, {
      onGame: (p) => {
        if (!p || p.game !== 'wt') { this.rc.leave(); hooks.onClosed('badmsg'); return; }
        if (p.k === 'rtc') {
          const m = cleanRtc(p);
          if (m && int(p.from, 0, MAX_PEOPLE - 1)) hooks.onRtc({ from: p.from, ...m });
          return;
        }
        if (p.k === 'take') { this.collect(p, clock); return; }
        const s = validState(p);
        if (!s || s.seq < this.seq) return;
        this.seq = s.seq; hooks.onState(s);
      },
      onStatus: (st) => { if (st === 'online') this.seq = -1; hooks.onStatus(st); },
      onClosed: (r) => hooks.onClosed(r),
      onMoved: (you) => {
        hooks.onNewHost?.();
        if (!you || !this.taken || !hooks.onTakeover) return false;
        hooks.onTakeover(this.taken);
        return true;
      },
    }, clock);
  }
  /** Ghép các mảnh của gói trao chủ phòng; đủ và đúng thì báo đã nhận. */
  private collect(p: any, clock: Clock) {
    if (typeof p.id !== 'string' || !int(p.n, 1, MAX_PARTS) || !int(p.i, 0, p.n - 1) || typeof p.part !== 'string') return;
    if (this.take?.id !== p.id) { this.take = { id: p.id, parts: new Array(p.n), got: 0 }; this.taken = null; }
    const t = this.take!;
    if (t.parts[p.i] === undefined) { t.parts[p.i] = p.part; t.got++; }
    if (t.got < t.parts.length) return;
    this.take = null;
    // đang tắt màn hình hay ở app khác thì đừng nhận: nhận rồi mà không chạy được là cả phòng đứng
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    try {
      const d = JSON.parse(t.parts.join(''));
      const room = cleanDump(d.room), code = String(d.code || '');
      if (!room || !validCode(code)) return;
      this.taken = { code, room, app: d.app, at: clock.now() };
      this.rc.send({ type: 'took', id: p.id });
    } catch {}
  }
  async join(code: string, name: string, token = ''): Promise<JoinInfo> {
    this.info = await this.rc.join(normCode(code), name, token);
    return this.info;
  }
  send(p: unknown) { this.rc.send(p); }
  leave() { this.rc.leave(); }
}
