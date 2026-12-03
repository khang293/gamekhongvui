// Ma Sói qua phòng online: máy chủ phòng chạy WGame, gửi cho mỗi người phần họ được biết, chuyển dòng chat theo kênh,
// và chuyển hộ lời bắt tay thoại (WebRTC) giữa hai người. Tiếng nói không đi qua đây, nó đi thẳng giữa các máy.
import { WGame, MAX_PLAYERS, type WState, type WLog, type WSettings } from './wolfGame';
import { RoomHost, RoomClient, History, HISTORY_MAX, chatStamp, makeCode, normCode, sanitizeName, cleanChat, realClock, type Clock, type RejectReason, type JoinInfo } from './net/room';
import { TransportError, type Transport } from './net/transport';
import { cleanRtc, type Rtc } from './net/voice';
export type { Rtc };

export interface WViewHooks {
  onState(s: WState): void;
  onLog(l: WLog): void;
  onRtc(m: Rtc): void;
}

const int = (v: unknown, lo = -1e9, hi = 1e9) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
export class WNetHost {
  game: WGame;
  room: RoomHost;
  closed = false;
  private past = new History<WLog>();
  private constructor(tr: Transport, clock: Clock, hostName: string, code: string, private view: WViewHooks) {
    this.game = new WGame({
      onState: () => this.publish(),
      onLog: (line, to) => {
        // giữ lại tin nhắn cho người vào sau: tin cả làng thì ai cũng đọc, tin của bầy Sói và người chết chỉ trả lại đúng người
        if (line.kind !== 'sys') {
          line = { ...line, at: Date.now() };
          const token = (slot: number) => this.room.members.find((x) => x.slot === slot)?.token || '';
          line = { ...line, n: this.past.add(line, token(line.slot), line.kind === 'chat' ? null : (to || []).map(token).filter(Boolean)) };
        }
        for (const m of this.room.members) {
          if (to && !to.includes(m.slot)) continue;
          if (m.local) this.view.onLog(line); else if (m.online) this.room.send(m, line);
        }
      },
    }, clock, { code });
    this.room = new RoomHost(tr, {
      canJoin: () => (this.game.running() ? 'started' : 'ok'),
      limit: () => MAX_PLAYERS,
      keepSeat: () => this.game.running(),
      onJoin: (m, re) => {
        if (re) this.game.markOnline(m.slot, true);
        this.game.join(m.slot, m.name);
        this.publish();
        for (const pack of this.past.packs(m.token)) this.room.send(m, { game: 'ms', k: 'hist', lines: pack.map((l) => ({ ...l, slot: l.mine ? m.slot : -1 })) });
      },
      onOnline: (m, on) => {
        if (m.local) return;
        if (!on && !this.game.running()) { this.room.removeMember(m, 'left'); return; }
        this.game.markOnline(m.slot, on);
      },
      onAway: (m) => this.game.markOnline(m.slot, false),
      onLeave: (m) => this.game.leave(m.slot),
      onIntent: (m, p) => this.intent(m.slot, p),
    }, { code, hostName, clock, maxSlots: MAX_PLAYERS });
  }
  static async create(makeTransport: () => Transport, hostName: string, view: WViewHooks, clock: Clock = realClock): Promise<WNetHost> {
    let lastErr: unknown = null;
    for (let i = 0; i < 6; i++) {
      const tr = makeTransport();
      const h = new WNetHost(tr, clock, hostName, makeCode(), view);
      try {
        await h.room.open();
        h.game.join(0, h.room.host.name);
        return h;
      } catch (e) {
        lastErr = e; try { tr.close(); } catch {}
        if (!(e instanceof TransportError && e.code === 'unavailable-id')) break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('create-failed');
  }
  private intent(from: number, p: any): boolean {
    if (p?.type !== 'rtc') return this.game.intent(from, p);
    const msg = cleanRtc(p);
    const a = this.game.player(from), b = int(p.peer, 0, MAX_PLAYERS - 1) ? this.game.player(p.peer) : undefined;
    // chỉ chuyển khi cả hai đang bật thoại, đúng phiên
    if (!msg || !a || !b || a === b || a.voice !== msg.v || b.voice !== msg.to) return false;
    const out: Rtc = { from, ...msg };
    const m = this.room.members.find((x) => x.slot === b.slot);
    if (!m) return false;
    if (m.local) this.view.onRtc(out); else this.room.send(m, { game: 'ms', k: 'rtc', ...out });
    return true;
  }
  publish() {
    if (this.closed || !this.room) return;
    for (const m of this.room.members) {
      if (m.local) this.view.onState(this.game.stateFor(m.slot));
      else if (m.online) this.room.send(m, this.game.stateFor(m.slot));
    }
  }
  get code() { return this.room.code; }
  send(p: unknown) { return this.intent(0, p); }
  /** Người đang mất kết nối không vào ván mới, nên trả ghế của họ trước. */
  private dropOffline() { for (const m of [...this.room.members]) if (!m.local && !m.online) this.room.removeMember(m, 'left'); }
  start() {
    if (this.game.running()) return false;
    this.dropOffline();
    this.past.clear(); // ván mới thì màn chat của mọi người cũng được xóa
    return this.game.start();
  }
  again() {
    if (this.game.running()) return;
    this.dropOffline();
    this.game.backToLobby();
  }
  setSettings(p: Partial<WSettings>) { this.game.setSettings(p); }
  close() { if (this.closed) return; this.closed = true; this.game.dispose(); this.room.close('hostLeft'); }
}

// ---------- khách ----------
const seat = (v: unknown) => int(v, 0, MAX_PLAYERS - 1);
const seatOr = (v: unknown) => (seat(v) ? (v as number) : -1);
const ROLES = ['', 'wolf', 'villager', 'seer', 'guard', 'witch', 'hunter', 'cupid'];
const PHASES = ['lobby', 'roles', 'cupid', 'night', 'witch', 'dawn', 'hunter', 'day', 'vote', 'verdict', 'over'];
const seats = (a: unknown) => (Array.isArray(a) ? a.filter(seat).slice(0, MAX_PLAYERS) as number[] : []);

/** Không tin dữ liệu từ máy chủ phòng: kiểm tra kiểu mọi thứ sẽ đưa lên trang. */
export function validState(s: any): WState | null {
  if (!s || typeof s !== 'object' || s.game !== 'ms' || s.k !== 'st') return null;
  if (!PHASES.includes(s.phase) || !int(s.seq, 0) || !seat(s.mySlot) || !int(s.day, 0, 999)) return null;
  if (s.ms !== null && typeof s.ms !== 'number') return null;
  if (!s.settings || !int(s.settings.day, 10, 600) || !s.news || !Array.isArray(s.players) || s.players.length > MAX_PLAYERS) return null;
  if (!s.players.every((p: any) => p && seat(p.slot) && ROLES.includes(p.role) && int(p.voice, 0))) return null;
  if (!Array.isArray(s.seen) || !Array.isArray(s.votes)) return null;
  const st = s.settings;
  return {
    game: 'ms', k: 'st', seq: s.seq, code: normCode(String(s.code || '')), phase: s.phase, day: s.day, ms: s.ms, mySlot: s.mySlot,
    settings: { day: st.day, guard: !!st.guard, witch: !!st.witch, hunter: !!st.hunter, cupid: !!st.cupid },
    players: s.players.map((p: any) => ({ slot: p.slot, name: sanitizeName(p.name), online: !!p.online, alive: !!p.alive, voice: p.voice, ready: !!p.ready, role: p.role })),
    lover: seatOr(s.lover), seen: s.seen.filter((x: any) => x && seat(x.slot)).map((x: any) => ({ slot: x.slot, wolf: !!x.wolf })),
    heal: !!s.heal, poison: !!s.poison, victim: seatOr(s.victim), lastGuard: seatOr(s.lastGuard), picked: seatOr(s.picked),
    votes: s.votes.filter((v: any) => Array.isArray(v) && seat(v[0]) && seat(v[1])).slice(0, MAX_PLAYERS).map((v: any) => [v[0], v[1]]),
    news: { kind: ['dawn', 'quiet', 'hang', 'tie', 'shot', 'noshot'].includes(s.news.kind) ? s.news.kind : '', dead: seats(s.news.dead) },
    winner: ['village', 'wolves', 'lovers'].includes(s.winner) ? s.winner : '', hunter: seatOr(s.hunter),
    tell: seats(s.tell), hear: seats(s.hear), chat: ['all', 'wolf', 'dead'].includes(s.chat) ? s.chat : '',
  };
}

export class WNetClient {
  rc: RoomClient;
  private seq = -1;
  private seen = 0; // số thứ tự dòng chat mới nhất đã nhận
  info: JoinInfo | null = null;
  constructor(factory: () => Transport, hooks: WViewHooks & { onStatus(st: 'online' | 'lost'): void; onClosed(r: RejectReason): void }, clock: Clock = realClock) {
    this.rc = new RoomClient(factory, {
      onGame: (p) => {
        if (!p || p.game !== 'ms') { this.rc.leave(); hooks.onClosed('badmsg'); return; }
        if (p.k === 'st') {
          const s = validState(p);
          if (!s || s.seq < this.seq) return;
          this.seq = s.seq; hooks.onState(s);
        } else if (p.k === 'rtc') {
          const m = cleanRtc(p);
          if (m && seat(p.from)) hooks.onRtc({ from: p.from, ...m });
        } else if (p.k === 'hist' && Array.isArray(p.lines)) {
          for (const l of p.lines.slice(0, HISTORY_MAX)) {
            if (!l || !['chat', 'wolf', 'dead'].includes(l.kind) || !int(l.n, 1) || l.n <= this.seen) continue;
            this.seen = l.n;
            hooks.onLog({ game: 'ms', k: 'log', kind: l.kind, slot: seatOr(l.slot), name: l.name ? sanitizeName(l.name) : '', text: cleanChat(l.text), code: '', at: chatStamp(l.at), old: true });
          }
        } else if (p.k === 'log' && ['chat', 'wolf', 'dead', 'sys'].includes(p.kind)) {
          if (int(p.n, 1)) this.seen = Math.max(this.seen, p.n);
          const code = ['join', 'leave', 'night', 'day', 'vote', 'lovers'].includes(p.code) ? p.code : '';
          hooks.onLog({ game: 'ms', k: 'log', kind: p.kind, slot: seatOr(p.slot), name: p.name ? sanitizeName(p.name) : '', text: cleanChat(p.text), code, at: chatStamp(p.at) });
        }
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
