// Phòng chơi online dùng chung cho mọi game (Tiến lên, sau này poker). Mô hình: một "chủ phòng" (host) chạy luật và giữ trạng thái,
// các "khách" (client) chỉ gửi ý định và nhận bản xem riêng của mình. File này lo phần hạ tầng:
// mã phòng, bắt tay (hello/welcome) có số phiên bản giao thức, gán ghế, mã nối lại (token), nhịp tim (ping/pong), kiểm tra
// kích thước và dạng tin nhắn, giới hạn tốc độ, chủ phòng thoát thì đóng phòng. Luật của game nằm ở file khác.
import { TransportError, type Transport } from './transport';

export const PROTOCOL = 1;
export const MAX_MSG = 16384;                // ký tự tối đa của một tin nhắn
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVXYZ23456789'; // bỏ I, L, O, 0, 1 cho khỏi nhầm, bỏ W vì khó đọc cho nhau
export const CODE_LEN = 5;
export const peerIdOf = (code: string) => 'gkv-' + code;

// ---------- Đồng hồ (có bản giả để thử) ----------
export interface Clock {
  now(): number;
  every(fn: () => void, ms: number): () => void;
  after(fn: () => void, ms: number): () => void;
}
export const realClock: Clock = {
  now: () => Date.now(),
  every: (fn, ms) => { const id = setInterval(fn, ms); return () => clearInterval(id); },
  after: (fn, ms) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
};
export class FakeClock implements Clock {
  t = 0;
  private seq = 0;
  private timers: { id: number; at: number; fn: () => void; every: number }[] = [];
  now() { return this.t; }
  every(fn: () => void, ms: number) { const id = ++this.seq; this.timers.push({ id, at: this.t + ms, fn, every: ms }); return () => this.cancel(id); }
  after(fn: () => void, ms: number) { const id = ++this.seq; this.timers.push({ id, at: this.t + ms, fn, every: 0 }); return () => this.cancel(id); }
  private cancel(id: number) { this.timers = this.timers.filter((x) => x.id !== id); }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void; every: number } | null = null;
      for (const x of this.timers) if (x.at <= end && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
      if (!next) break;
      this.t = Math.max(this.t, next.at);
      if (next.every) next.at += next.every; else this.timers = this.timers.filter((x) => x.id !== next!.id);
      next.fn();
    }
    this.t = end;
  }
}

// ---------- Tiện ích ----------
export function makeCode(rng: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[Math.floor(rng() * CODE_ALPHABET.length)];
  return s;
}
export const normCode = (s: string) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
export const validCode = (s: string) => s.length === CODE_LEN && [...s].every((c) => CODE_ALPHABET.includes(c));

export function newToken(): string {
  const a = new Uint8Array(12);
  (globalThis.crypto as Crypto).getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const TOKEN_RE = /^[0-9a-f]{24}$/;

/** Làm sạch tên người chơi: bỏ ký tự điều khiển và ký tự HTML, tối đa 16 ký tự. */
export function sanitizeName(s: unknown, fallback = 'Người chơi'): string {
  let t = typeof s === 'string' ? s : '';
  t = t.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>&"'`\x5c]/g, '').replace(/\s+/g, ' ').trim();
  t = [...t].slice(0, 16).join('').trim();
  return t || fallback;
}
export const escapeHtml = (s: string) => s.replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c] as string));

export type RejectReason = 'version' | 'full' | 'started' | 'noroom' | 'timeout' | 'network' | 'closed' | 'badmsg' | 'kicked' | 'hostLeft' | 'lost';
export class RoomError extends Error { constructor(public reason: RejectReason, msg?: string) { super(msg || reason); } }

type Env = { v: number; t: string; [k: string]: unknown };
const TYPES = new Set(['hello', 'welcome', 'reject', 'ping', 'pong', 'g', 'chat', 'hist', 'closed', 'bye', 'moved']);

/** Đọc và kiểm tra một tin nhắn thô. Trả null nếu hỏng, quá dài hoặc sai dạng. */
export function parseEnvelope(raw: unknown): Env | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_MSG) return null;
  let o: any;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (typeof o.t !== 'string' || !TYPES.has(o.t)) return null;
  if (typeof o.v !== 'number') return null;
  return o as Env;
}
const enc = (t: string, rest: Record<string, unknown> = {}) => JSON.stringify({ v: PROTOCOL, t, ...rest });

// ---------- Chat trong phòng ----------
// Khách gửi {t:'chat', text}; chủ phòng làm sạch, hạn chế tốc độ rồi phát cho mọi người kèm ghế và tên người gửi.
export const CHAT_MAX = 120;
export const CHAT_GAP_MS = 700;
export interface ChatMsg {
  slot: number; name: string; text: string;
  old?: boolean;  // tin gửi lại cho người vào sau: không kêu, không hiện bong bóng
  mine?: boolean; // tin cũ do chính người này gửi
  at?: number;    // lúc chủ phòng nhận tin (mili giây), để người vào sau thấy đúng giờ đã nhắn
}
export const chatStamp = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 && v < 8.64e15 ? v : undefined);
/** Giờ:phút theo máy người xem. */
export function chatTime(at?: number): string {
  if (!at) return '';
  const d = new Date(at), two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** Bỏ ký tự điều khiển, gộp khoảng trắng, cắt tối đa CHAT_MAX ký tự. Chỉ được hiển thị bằng textContent. */
export function cleanChat(s: unknown): string {
  const t = (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...t].slice(0, CHAT_MAX).join('');
}

// ---------- Tin cũ cho người vào sau ----------
// Chủ phòng giữ tạm trong bộ nhớ (không lưu trên máy chủ), phòng đóng là mất.
export const HISTORY_MAX = 10000; // coi như giữ hết một buổi chơi; có chặn trên để phòng mở cả ngày không phình mãi
const PACK_CHARS = 11000; // mỗi gói gửi lại phải nhỏ hơn MAX_MSG
export type Past<T> = T & { n: number; mine: boolean };
export class History<T extends object> {
  private items: { n: number; from: string; to: Set<string> | null; line: T }[] = [];
  private seq = 0;
  /** from = mã nối lại của người gửi; to = mã những người được đọc (null = cả phòng, kể cả người vào sau). Trả số thứ tự. */
  add(line: T, from: string, to: string[] | null = null): number {
    this.items.push({ n: ++this.seq, from, to: to && new Set(to), line });
    if (this.items.length > HISTORY_MAX) this.items.shift();
    return this.seq;
  }
  /** Những dòng người này được đọc, chia thành các gói vừa một tin nhắn. */
  packs(token: string): Past<T>[][] {
    const out: Past<T>[][] = [];
    let size = PACK_CHARS;
    for (const x of this.items) {
      if (x.to && !x.to.has(token)) continue;
      const line = { ...x.line, n: x.n, mine: x.from === token };
      const len = JSON.stringify(line).length + 1;
      if (size + len > PACK_CHARS) { out.push([]); size = 0; }
      out[out.length - 1].push(line);
      size += len;
    }
    return out;
  }
  clear() { this.items = []; }
  /** Gói lại và nạp lại khi trao chủ phòng. Giữ nguyên số thứ tự để khách không nhận trùng. */
  dump(): PastDump<T> { return { seq: this.seq, items: this.items.map((x) => [x.n, x.from, x.to && [...x.to], x.line]) }; }
  load(d: PastDump<T>) {
    this.seq = d.seq;
    this.items = d.items.slice(-HISTORY_MAX).map(([n, from, to, line]) => ({ n, from, to: to && new Set(to), line }));
  }
}
export type PastDump<T> = { seq: number; items: [number, string, string[] | null, T][] };

// ---------- Trao chủ phòng ----------
/** Những gì phòng chung phải mang sang máy chủ mới: ai ngồi đâu (kèm mã nối lại) và tin cũ. Người nhận luôn ngồi ghế 0. */
export interface RoomDump {
  members: { slot: number; name: string; token: string }[];
  past: PastDump<{ name: string; text: string; at: number }>;
}
const WAIT_BACK_MS = 30000; // máy chủ mới giữ ghế chờ mọi người nối lại chừng này
/** Kiểm tra gói nhận từ máy chủ cũ. */
export function cleanDump(d: any): RoomDump | null {
  if (!d || !Array.isArray(d.members) || !d.past || !Array.isArray(d.past.items) || !Number.isInteger(d.past.seq)) return null;
  const members: RoomDump['members'] = [];
  for (const m of d.members.slice(0, 64)) {
    if (!m || !Number.isInteger(m.slot) || m.slot < 0 || m.slot > 63 || !TOKEN_RE.test(String(m.token))) return null;
    if (members.some((x) => x.slot === m.slot || x.token === m.token)) return null;
    members.push({ slot: m.slot, name: sanitizeName(m.name), token: m.token });
  }
  if (!members.some((m) => m.slot === 0)) return null;
  const items: RoomDump['past']['items'] = [];
  for (const x of d.past.items.slice(-HISTORY_MAX)) {
    if (!Array.isArray(x) || !Number.isInteger(x[0]) || typeof x[1] !== 'string') continue;
    const text = cleanChat(x[3]?.text);
    if (text) items.push([x[0], x[1], null, { name: sanitizeName(x[3].name), text, at: chatStamp(x[3].at) || 0 }]);
  }
  return { members, past: { seq: d.past.seq, items } };
}

// ---------- Chủ phòng ----------
export interface Member {
  slot: number; name: string; token: string; peerId: string | null;
  online: boolean; lastSeen: number; offlineSince: number; local: boolean;
  left?: boolean; // đã bấm rời giữa ván, ghế còn giữ cho họ
  waiting?: boolean; // vừa đổi máy chủ, đang chờ người này nối lại
}
export interface HostHooks {
  /** 'ok' khi còn cho vào (sảnh), 'started' khi ván đã bắt đầu (chỉ người cũ có token được nối lại) */
  canJoin(): 'ok' | 'started';
  /** số ghế người tối đa hiện tại (theo cài đặt của chủ phòng) */
  limit(): number;
  onJoin(m: Member, reconnect: boolean): void;
  onOnline(m: Member, online: boolean): void;
  onLeave(m: Member, why: 'left' | 'kicked'): void;
  onIntent(m: Member, payload: any): void;
  /** có giữ ghế cho người bấm rời không; mặc định: giữ khi ván đã bắt đầu */
  keepSeat?(): boolean;
  /** người đó vừa rời nhưng còn giữ ghế (máy đánh thay ngay) */
  onAway?(m: Member): void;
}
export interface HostOpts {
  code: string; hostName: string; clock?: Clock; maxSlots?: number;
  heartbeatMs?: number; timeoutMs?: number; helloMs?: number;
  restore?: RoomDump; // nhận chủ phòng từ máy khác
}

export class RoomHost {
  readonly code: string;
  readonly clock: Clock;
  readonly maxSlots: number;
  readonly heartbeatMs: number;
  readonly timeoutMs: number;
  readonly helloMs: number;
  members: Member[] = [];
  private byPeer = new Map<string, Member>();
  private pending = new Map<string, () => void>(); // peer chưa hello -> hủy hẹn giờ
  private buckets = new Map<string, { n: number; at: number }>();
  private stopBeat: (() => void) | null = null;
  closed = false;
  stats = { rejected: 0, badmsg: 0 };
  onChat: ((m: ChatMsg) => void) | null = null;
  private chatAt = new Map<number, number>();
  private past = new History<{ name: string; text: string; at: number }>();

  constructor(private tr: Transport, private hooks: HostHooks, opts: HostOpts) {
    this.code = opts.code;
    this.clock = opts.clock || realClock;
    this.maxSlots = opts.maxSlots ?? 4;
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.timeoutMs = opts.timeoutMs ?? 15000;
    this.helloMs = opts.helloMs ?? 10000;
    const me: Member = { slot: 0, name: sanitizeName(opts.hostName), token: newToken(), peerId: null, online: true, lastSeen: this.clock.now(), offlineSince: 0, local: true };
    this.members.push(me);
    if (opts.restore) {
      for (const r of opts.restore.members) {
        if (r.slot === 0) { me.name = r.name; me.token = r.token; continue; }
        this.members.push({ ...r, peerId: null, online: false, lastSeen: this.clock.now(), offlineSince: this.clock.now(), local: false, waiting: true });
      }
      this.past.load(opts.restore.past);
    }
  }
  get host(): Member { return this.members[0]; }

  async open(): Promise<void> {
    await this.tr.open(peerIdOf(this.code));
    this.tr.onPeerJoin((p) => this.peerJoin(p));
    this.tr.onPeerLeave((p) => this.peerLeave(p));
    this.tr.onMessage((from, raw) => this.onRaw(from, raw));
    this.stopBeat = this.clock.every(() => this.beat(), this.heartbeatMs);
  }

  private peerJoin(p: string) {
    if (this.closed) return;
    this.pending.get(p)?.();
    this.pending.set(p, this.clock.after(() => { this.pending.delete(p); if (!this.byPeer.has(p)) this.tr.disconnect(p); }, this.helloMs));
  }
  private peerLeave(p: string) {
    this.pending.get(p)?.(); this.pending.delete(p); this.buckets.delete(p);
    const m = this.byPeer.get(p);
    if (!m) return;
    this.byPeer.delete(p);
    if (m.peerId === p) { m.peerId = null; this.setOnline(m, false); }
  }
  private setOnline(m: Member, on: boolean) {
    if (m.online === on) return;
    m.online = on; m.offlineSince = on ? 0 : this.clock.now();
    this.hooks.onOnline(m, on);
  }
  private allow(p: string): boolean {
    const t = this.clock.now();
    const b = this.buckets.get(p) || { n: 40, at: t };
    b.n = Math.min(40, b.n + ((t - b.at) / 1000) * 25); b.at = t;
    if (b.n < 1) { this.buckets.set(p, b); return false; }
    b.n -= 1; this.buckets.set(p, b); return true;
  }
  private reject(p: string, reason: RejectReason) {
    this.stats.rejected++;
    this.tr.send(p, enc('reject', { reason }));
    this.pending.get(p)?.();
    this.pending.set(p, this.clock.after(() => { this.pending.delete(p); if (!this.byPeer.has(p)) this.tr.disconnect(p); }, 1500));
  }

  private onRaw(from: string, raw: string) {
    if (this.closed) return;
    if (!this.allow(from)) { this.stats.badmsg++; return; }
    const e = parseEnvelope(raw);
    if (!e) { this.stats.badmsg++; if (!this.byPeer.has(from)) this.reject(from, 'badmsg'); return; }
    const m = this.byPeer.get(from);
    if (m) m.lastSeen = this.clock.now();
    switch (e.t) {
      case 'hello': return this.onHello(from, e);
      case 'ping': if (m) this.tr.send(from, enc('pong')); return;
      case 'pong': return;
      case 'bye': if (m) this.bye(m); return;
      case 'g': if (m) this.hooks.onIntent(m, e.p); return;
      case 'chat': if (m) this.chat(m, e.text); return;
      default: return; // khách không được gửi welcome/reject/closed
    }
  }

  private onHello(from: string, e: Env) {
    if (this.byPeer.has(from)) return;
    if (e.v !== PROTOCOL) return this.reject(from, 'version');
    const name = sanitizeName(e.name);
    const token = typeof e.token === 'string' && TOKEN_RE.test(e.token) ? e.token : '';
    // nối lại bằng token của người cũ
    const old = token ? this.members.find((x) => !x.local && x.token === token) : undefined;
    if (old) {
      if (old.peerId && old.peerId !== from) { const op = old.peerId; this.byPeer.delete(op); old.peerId = null; this.tr.disconnect(op); }
      this.pending.get(from)?.(); this.pending.delete(from);
      old.peerId = from; old.lastSeen = this.clock.now(); old.left = false; old.waiting = false; this.byPeer.set(from, old);
      this.tr.send(from, enc('welcome', { slot: old.slot, token: old.token, code: this.code, name: old.name, reconnect: true }));
      this.setOnline(old, true);
      this.hooks.onJoin(old, true);
      this.sendPast(old);
      return;
    }
    if (this.hooks.canJoin() !== 'ok') return this.reject(from, 'started');
    const free = () => {
      const used = new Set(this.members.map((x) => x.slot));
      for (let i = 0; i < Math.min(this.maxSlots, this.hooks.limit()); i++) if (!used.has(i)) return i;
      return -1;
    };
    let slot = free();
    // hết chỗ: người mới được lấy ghế của người đã rời hẳn
    const gone = slot < 0 ? this.members.find((x) => x.left && !x.online) : undefined;
    if (gone) { this.removeMember(gone, 'left'); slot = free(); }
    if (slot < 0) return this.reject(from, 'full');
    this.pending.get(from)?.(); this.pending.delete(from);
    const nm: Member = { slot, name, token: newToken(), peerId: from, online: true, lastSeen: this.clock.now(), offlineSince: 0, local: false };
    this.members.push(nm); this.byPeer.set(from, nm);
    this.tr.send(from, enc('welcome', { slot, token: nm.token, code: this.code, name, reconnect: false }));
    this.hooks.onJoin(nm, false);
    this.sendPast(nm);
  }

  private sendPast(m: Member) {
    for (const pack of this.past.packs(m.token)) {
      if (!m.peerId) return;
      // ghế có thể đã đổi người, nên chỉ tin của chính họ mới mang số ghế
      this.tr.send(m.peerId, enc('hist', { lines: pack.map((p) => ({ n: p.n, slot: p.mine ? m.slot : -1, name: p.name, text: p.text, at: p.at, mine: p.mine })) }));
    }
  }

  private keeps(): boolean { return this.hooks.keepSeat ? this.hooks.keepSeat() : this.hooks.canJoin() === 'started'; }
  /** Khách bấm rời: giữa ván thì giữ ghế để họ vào lại bằng mã phòng, còn không thì xóa. */
  private bye(m: Member) {
    if (!this.keeps()) return this.removeMember(m, 'left');
    const p = m.peerId;
    if (p) { this.byPeer.delete(p); m.peerId = null; this.clock.after(() => this.tr.disconnect(p), 300); }
    m.left = true;
    m.online = false; m.offlineSince = this.clock.now();
    if (this.hooks.onAway) this.hooks.onAway(m); else this.hooks.onOnline(m, false);
  }

  private beat() {
    if (this.closed) return;
    const t = this.clock.now();
    for (const m of [...this.members]) if (m.waiting && !m.online && t - m.offlineSince > WAIT_BACK_MS) this.removeMember(m, 'left');
    // ván đã xong, về phòng chờ: bỏ ghế của người đã rời
    if (!this.keeps()) for (const m of [...this.members]) if (m.left && !m.online) this.removeMember(m, 'left');
    for (const m of [...this.members]) {
      if (m.local || !m.peerId) continue;
      if (t - m.lastSeen > this.timeoutMs) { const p = m.peerId; this.tr.disconnect(p); this.peerLeave(p); continue; }
      this.tr.send(m.peerId, enc('ping'));
    }
  }

  private chat(from: Member, raw: unknown) {
    const text = cleanChat(raw);
    if (!text || this.closed) return;
    const t = this.clock.now();
    if (t - (this.chatAt.get(from.slot) ?? -1e9) < CHAT_GAP_MS) return;
    this.chatAt.set(from.slot, t);
    const msg = { slot: from.slot, name: from.name, text, at: Date.now() };
    const n = text.startsWith('~nem:') ? 0 : this.past.add({ name: from.name, text, at: msg.at }, from.token); // ném đồ thì không giữ
    for (const x of this.members) if (!x.local && x.peerId) this.tr.send(x.peerId, enc('chat', { ...msg, n }));
    this.onChat?.(msg);
  }
  /** Chủ phòng nói */
  say(text: string) { this.chat(this.host, text); }
  /** Máy vừa nhận chủ phòng: đưa tin cũ lên khung chat của chính mình. */
  replay() {
    for (const p of this.past.packs(this.host.token).flat()) this.onChat?.({ slot: p.mine ? 0 : -1, name: p.name, text: p.text, at: p.at, old: true, mine: p.mine });
  }
  /** Gói phòng để trao cho một người: họ về ghế 0, mình sang ghế của họ. */
  dumpFor(to: Member): RoomDump {
    const members = this.members.filter((m) => m.local || m.online).map((m) => ({ slot: m === to ? 0 : m.local ? to.slot : m.slot, name: m.name, token: m.token }));
    return { members, past: this.past.dump() };
  }
  /** Đã trao xong: báo mọi người nối lại vào máy chủ mới rồi nhả mã phòng (không gửi 'closed'). */
  moveAway(to: Member) {
    if (this.closed) return;
    for (const m of this.members) if (!m.local && m.peerId) this.tr.send(m.peerId, enc('moved', { you: m === to }));
    this.closed = true;
    this.stopBeat?.();
    for (const c of this.pending.values()) c();
    this.pending.clear();
    this.clock.after(() => this.tr.close(), 400);
  }

  removeMember(m: Member, why: 'left' | 'kicked') {
    if (m.local) return;
    const i = this.members.indexOf(m);
    if (i < 0) return;
    this.members.splice(i, 1);
    if (m.peerId) {
      const p = m.peerId; this.byPeer.delete(p);
      if (why === 'kicked') this.tr.send(p, enc('closed', { reason: 'kicked' }));
      this.clock.after(() => this.tr.disconnect(p), 300);
      m.peerId = null;
    }
    m.online = false;
    this.hooks.onLeave(m, why);
  }

  /** Gửi một tin của game tới một khách (chủ phòng tự xử lý phần của mình, không gửi qua mạng). */
  send(m: Member, payload: unknown) {
    if (m.local || !m.peerId || this.closed) return;
    const s = enc('g', { p: payload });
    this.tr.send(m.peerId, s);
  }

  close(reason: RejectReason = 'hostLeft') {
    if (this.closed) return;
    for (const m of this.members) if (!m.local && m.peerId) this.tr.send(m.peerId, enc('closed', { reason }));
    this.closed = true;
    this.stopBeat?.();
    for (const c of this.pending.values()) c();
    this.pending.clear();
    // cho tin 'closed' kịp đi trước khi ngắt
    this.clock.after(() => this.tr.close(), 400);
  }
}

// ---------- Khách ----------
export interface ClientHooks {
  onGame(payload: any): void;
  onStatus(status: 'online' | 'lost'): void;
  onClosed(reason: RejectReason): void;
  /** chủ phòng vừa được trao đi; you = mình là người nhận. Trả true nếu trang tự lo tiếp, không cần nối lại */
  onMoved?(you: boolean): boolean;
}
export interface JoinInfo { slot: number; token: string; code: string; name: string; reconnect: boolean }

// Mã ghế nhớ theo mã phòng: chỉ ghi khi rời, mất mạng hay đóng trang, để nhập lại mã là về đúng ghế.
// (Không ghi lúc đang chơi, nên mở tab thứ hai cùng trình duyệt không giành ghế của tab đầu.)
const seatKey = (code: string) => 'gkv-seat:' + code;
const seatStore = {
  get(code: string): string { try { return localStorage.getItem(seatKey(code)) || ''; } catch { return ''; } },
  set(code: string, token: string) { try { localStorage.setItem(seatKey(code), token); } catch {} },
  drop(code: string) { try { localStorage.removeItem(seatKey(code)); } catch {} },
};

export class RoomClient {
  status: 'idle' | 'connecting' | 'online' | 'lost' | 'closed' = 'idle';
  info: JoinInfo | null = null;
  private chatCb: ((m: ChatMsg) => void) | null = null;
  private held: ChatMsg[] = [];   // tin tới trước khi trang mở khung chat
  private seen = 0;               // số thứ tự tin mới nhất đã nhận, để nối lại không bị lặp
  get onChat() { return this.chatCb; }
  set onChat(cb: ((m: ChatMsg) => void) | null) {
    this.chatCb = cb;
    if (cb) for (const m of this.held.splice(0)) cb(m);
  }
  private deliver(m: ChatMsg) {
    if (this.chatCb) return this.chatCb(m);
    this.held.push(m);
    if (this.held.length > HISTORY_MAX) this.held.shift();
  }
  private tr: Transport | null = null;
  private hostId = '';
  private myName = '';
  private lastHostMsg = 0;
  private stopBeat: (() => void) | null = null;
  private recoTimer: (() => void) | null = null;
  private lostAt = 0;
  private movingUntil = 0; // đang đổi máy chủ: chưa thấy phòng thì cứ thử lại
  private code = '';
  private readonly remember = () => { if (this.info?.token && this.code) seatStore.set(this.code, this.info.token); };

  constructor(private factory: () => Transport, private hooks: ClientHooks, private clock: Clock = realClock, private opts: { heartbeatMs?: number; timeoutMs?: number; graceMs?: number; retryMs?: number; connectMs?: number } = {}) {}
  private get timeoutMs() { return this.opts.timeoutMs ?? 15000; }
  private get graceMs() { return this.opts.graceMs ?? 60000; }

  /** Nối vào phòng. Có token cũ thì xin lại đúng ghế. Reject bằng RoomError. */
  async join(code: string, name: string, token = ''): Promise<JoinInfo> {
    this.status = 'connecting';
    this.hostId = peerIdOf(code); this.myName = sanitizeName(name); this.code = code;
    try {
      const info = await this.attempt(token || seatStore.get(code));
      this.info = info;
      seatStore.drop(code);
      if (typeof window !== 'undefined') window.addEventListener('pagehide', this.remember);
      this.status = 'online';
      this.lastHostMsg = this.clock.now();
      this.stopBeat = this.clock.every(() => this.beat(), this.opts.heartbeatMs ?? 5000);
      return info;
    } catch (e) {
      this.status = 'closed';
      throw e instanceof RoomError ? e : new RoomError('network');
    }
  }

  private async attempt(token: string): Promise<JoinInfo> {
    this.tr?.close();
    const tr = this.factory();
    this.tr = tr;
    try { await tr.open(); } catch (e) { throw new RoomError(e instanceof TransportError && e.code === 'timeout' ? 'timeout' : 'network'); }
    try { await tr.connect(this.hostId, this.opts.connectMs ?? 12000); } catch (e) {
      const c = e instanceof TransportError ? e.code : 'network';
      throw new RoomError(c === 'no-peer' ? 'noroom' : c === 'timeout' ? 'timeout' : 'network');
    }
    return new Promise<JoinInfo>((resolve, reject) => {
      let done = false;
      const fin = (f: () => void) => { if (done) return; done = true; stop(); f(); };
      const stop = this.clock.after(() => fin(() => reject(new RoomError('timeout'))), 10000);
      tr.onMessage((from, raw) => {
        if (from !== this.hostId) return;
        const e = parseEnvelope(raw);
        if (!e) return;
        this.lastHostMsg = this.clock.now();
        if (!done) {
          if (e.t === 'welcome' && typeof e.slot === 'number' && typeof e.token === 'string') {
            return fin(() => resolve({ slot: e.slot as number, token: e.token as string, code: String(e.code || ''), name: String(e.name || this.myName), reconnect: !!e.reconnect }));
          }
          if (e.t === 'reject') return fin(() => reject(new RoomError(String(e.reason) as RejectReason)));
          if (e.t === 'closed') return fin(() => reject(new RoomError('closed')));
          return;
        }
        this.onHostMsg(e);
      });
      tr.onPeerLeave((p) => { if (p === this.hostId) { if (!done) fin(() => reject(new RoomError('closed'))); else this.connectionLost(); } });
      tr.send(this.hostId, enc('hello', { name: this.myName, token }));
    });
  }

  private onHostMsg(e: Env) {
    switch (e.t) {
      case 'ping': this.tr?.send(this.hostId, enc('pong')); return;
      case 'g': this.hooks.onGame(e.p); return;
      case 'chat': {
        const text = cleanChat(e.text);
        if (Number.isInteger(e.n)) this.seen = Math.max(this.seen, e.n as number);
        if (text && Number.isInteger(e.slot)) this.deliver({ slot: e.slot as number, name: sanitizeName(e.name), text, at: chatStamp(e.at) });
        return;
      }
      case 'hist': {
        if (!Array.isArray(e.lines)) return;
        for (const l of e.lines.slice(0, HISTORY_MAX) as any[]) {
          const text = cleanChat(l?.text);
          if (!text || !Number.isInteger(l.n) || l.n <= this.seen || !Number.isInteger(l.slot)) continue;
          this.seen = l.n;
          this.deliver({ slot: l.slot, name: sanitizeName(l.name), text, at: chatStamp(l.at), old: true, mine: !!l.mine });
        }
        return;
      }
      case 'closed': this.finish(String(e.reason || 'hostLeft') as RejectReason); return;
      case 'moved': {
        if (this.hooks.onMoved?.(!!e.you)) { this.detach(); return; }
        this.movingUntil = this.clock.now() + 30000;
        this.connectionLost();
        return;
      }
      default: return;
    }
  }
  /** Bỏ kết nối mà không báo rời (máy này sắp thành chủ phòng). */
  private detach() {
    if (this.status === 'closed') return;
    this.status = 'closed';
    this.forget(false);
    this.stopBeat?.(); this.recoTimer?.();
    try { this.tr?.close(); } catch {}
  }

  private beat() {
    if (this.status !== 'online') return;
    if (this.clock.now() - this.lastHostMsg > this.timeoutMs) this.connectionLost();
  }

  private connectionLost() {
    if (this.status !== 'online') return;
    this.status = 'lost'; this.lostAt = this.clock.now();
    this.hooks.onStatus('lost');
    this.tryRecover();
  }
  private tryRecover() {
    this.recoTimer?.();
    this.recoTimer = this.clock.after(async () => {
      if (this.status !== 'lost') return;
      if (this.clock.now() - this.lostAt > this.graceMs) { this.finish('lost'); return; }
      try {
        const info = await this.attempt(this.info?.token || '');
        if (this.status !== 'lost') return;
        this.info = info; this.status = 'online'; this.lastHostMsg = this.clock.now();
        this.hooks.onStatus('online');
      } catch (e) {
        const r = e instanceof RoomError ? e.reason : 'network';
        const waitNewHost = (r === 'noroom' || r === 'closed') && this.clock.now() < this.movingUntil;
        if (!waitNewHost && (r === 'noroom' || r === 'closed' || r === 'started' || r === 'full' || r === 'version')) { this.finish('closed'); return; }
        this.tryRecover();
      }
    }, this.opts.retryMs ?? 3000);
  }

  send(payload: unknown) {
    if (this.status !== 'online') return;
    this.tr?.send(this.hostId, enc('g', { p: payload }));
  }
  say(text: string) {
    const t = cleanChat(text);
    if (t && this.status === 'online') this.tr?.send(this.hostId, enc('chat', { text: t }));
  }
  private finish(reason: RejectReason) {
    if (this.status === 'closed') return;
    this.status = 'closed';
    this.stopBeat?.(); this.recoTimer?.();
    this.forget(reason === 'lost' || reason === 'closed');
    try { this.tr?.close(); } catch {}
    this.hooks.onClosed(reason);
  }
  private forget(keep: boolean) {
    if (keep) this.remember();
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.remember);
  }
  leave() {
    if (this.status === 'closed') return;
    if (this.status === 'online') this.tr?.send(this.hostId, enc('bye'));
    this.status = 'closed';
    this.forget(true);
    this.stopBeat?.(); this.recoTimer?.();
    this.clock.after(() => { try { this.tr?.close(); } catch {} }, 300);
  }
}
