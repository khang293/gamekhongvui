// Xem chung YouTube: máy chủ phòng giữ danh sách chờ và vị trí đang phát, ai cũng điều khiển được.
// Video không đi qua phòng: mỗi máy tự mở từ YouTube, phòng chỉ nói "bài nào, đang phát hay dừng, ở giây mấy".
// File này không phụ thuộc mạng hay giao diện nên chạy thử được bằng đồng hồ giả.
import { sanitizeName, realClock, type Clock } from './net/room';

export const MAX_PEOPLE = 15;
export const MAX_QUEUE = 50;
export const MAX_POS = 86400;
const VID_RE = /^[A-Za-z0-9_-]{11}$/;

export interface Track { key: number; vid: string; title: string; by: string }
export interface WatchDump { queue: Track[]; cur: number; playing: boolean; pos: number; by: string; ended: boolean; nextKey: number; seq: number }
export interface WatchState {
  game: 'wt'; k: 'st'; seq: number; code: string; mySlot: number;
  people: { slot: number; name: string; voice: number }[];
  queue: Track[];
  cur: number;        // key của bài đang phát, 0 = chưa có
  playing: boolean;
  pos: number;        // giây, tính tại lúc gửi
  by: string;         // người vừa điều khiển
}

/** Lấy mã video từ link YouTube (hoặc chính mã 11 ký tự). Trả '' nếu không phải. */
export function videoId(input: unknown): string {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!s || s.length > 500) return '';
  if (VID_RE.test(s)) return s;
  const found = /(?<![\w.\/-])(?:https?:\/\/)?(?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/\S+/i.exec(s); // link chia sẻ có khi kèm chữ
  if (!found) return '';
  let u: URL;
  try { u = new URL(/^https?:/i.test(found[0]) ? found[0] : 'https://' + found[0]); } catch { return ''; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.split('/')[1] || '';
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const [, first, second] = u.pathname.split('/');
    id = first === 'watch' ? u.searchParams.get('v') || '' : ['shorts', 'live', 'embed', 'v'].includes(first) ? second || '' : '';
  }
  return VID_RE.test(id) ? id : '';
}
export const cleanTitle = (s: unknown) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(MAX_POS, v)) : null);

export class WatchRoom {
  people: { slot: number; name: string; voice: number }[] = [];
  queue: Track[] = [];
  cur = 0;
  playing = false;
  by = '';
  seq = 0;
  private base = 0;   // vị trí tại thời điểm since
  private since = 0;
  private nextKey = 1;

  constructor(private onState: () => void, private clock: Clock = realClock, private code = '') {}
  private notify() { this.seq++; this.onState(); }
  position() { return this.playing ? Math.min(MAX_POS, this.base + (this.clock.now() - this.since) / 1000) : this.base; }
  private set(pos: number, playing: boolean) { this.base = pos; this.since = this.clock.now(); this.playing = playing; }
  private index() { return this.queue.findIndex((t) => t.key === this.cur); }
  private open(key: number) { this.cur = key; this.set(0, !!key); }

  join(slot: number, name: string) {
    if (!this.people.some((p) => p.slot === slot)) this.people.push({ slot, name: sanitizeName(name), voice: 0 });
    this.people.sort((a, b) => a.slot - b.slot);
    this.notify();
  }
  leave(slot: number) {
    this.people = this.people.filter((p) => p.slot !== slot);
    this.notify();
  }

  /** Ý định của một người. Luôn kiểm tra lại, không tin dữ liệu gửi tới. */
  intent(slot: number, p: any): boolean {
    const me = this.people.find((x) => x.slot === slot);
    if (!me || !p || typeof p !== 'object') return false;
    const track = this.queue.find((t) => t.key === p.key);
    switch (p.type) {
      case 'voice': { // mã phiên thoại, 0 = tắt
        const v = Number.isInteger(p.v) && p.v >= 0 && p.v <= 1e9 ? p.v : 0;
        if (me.voice === v) return false;
        me.voice = v;
        break;
      }
      case 'add': {
        const vid = videoId(p.vid);
        if (!vid) return false;
        if (this.queue.length >= MAX_QUEUE) {
          // đầy thì bỏ bài cũ nhất đã phát qua
          if (this.index() <= 0) return false;
          this.queue.shift();
        }
        const t: Track = { key: this.nextKey++, vid, title: '', by: me.name };
        this.queue.push(t);
        // chưa có gì hoặc bài trước đã hết thì phát luôn
        if (!this.cur || p.now === true || (this.ended && this.queue[this.queue.length - 2]?.key === this.cur)) { this.open(t.key); this.by = me.name; }
        this.ended = false;
        break;
      }
      case 'play': case 'pause': case 'seek': {
        // key để bỏ lệnh đến muộn của bài trước
        const pos = num(p.pos);
        if (!this.cur || p.key !== this.cur || pos === null) return false;
        this.set(pos, p.type === 'play' ? true : p.type === 'pause' ? false : this.playing);
        this.ended = false;
        this.by = me.name;
        break;
      }
      case 'pick':
        if (!track) return false;
        this.open(track.key); this.by = me.name; this.ended = false;
        break;
      case 'next': case 'ended': {
        // 'ended' đến từ mọi máy cùng lúc: chỉ máy đầu tiên làm chuyển bài
        if (!this.cur || p.key !== this.cur) return false;
        const after = this.queue[this.index() + 1];
        if (after) { this.open(after.key); this.ended = false; }
        else {
          if (p.type === 'next' || this.ended) return false;
          this.ended = true; this.set(this.position(), false);
        }
        this.by = p.type === 'next' ? me.name : '';
        break;
      }
      case 'move': { // đổi chỗ với bài ngay trên (-1) hoặc ngay dưới (1); bài đang phát không bị ngắt
        if (!track || (p.dir !== -1 && p.dir !== 1)) return false;
        const i = this.queue.indexOf(track), j = i + p.dir;
        if (j < 0 || j >= this.queue.length) return false;
        [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
        break;
      }
      case 'remove': {
        if (!track) return false;
        const i = this.queue.indexOf(track);
        this.queue.splice(i, 1);
        if (track.key === this.cur) this.open(this.queue[i]?.key || 0);
        break;
      }
      case 'title': {
        const title = cleanTitle(p.title);
        if (!track || track.title || !title) return false;
        track.title = title;
        break;
      }
      default: return false;
    }
    this.notify();
    return true;
  }
  private ended = false; // bài cuối đã phát hết

  /** Gói danh sách và vị trí để trao cho máy chủ mới. */
  dump(): WatchDump {
    return { queue: this.queue.map((t) => ({ ...t })), cur: this.cur, playing: this.playing, pos: this.position(), by: this.by, ended: this.ended, nextKey: this.nextKey, seq: this.seq };
  }
  /** elapsed = số giây đã trôi từ lúc gói, để nhạc không bị lùi lại. */
  load(d: any, elapsed = 0) {
    const queue: Track[] = [];
    for (const t of Array.isArray(d?.queue) ? d.queue.slice(0, MAX_QUEUE) : []) {
      if (t && Number.isInteger(t.key) && t.key > 0 && videoId(t.vid) === t.vid) queue.push({ key: t.key, vid: t.vid, title: cleanTitle(t.title), by: sanitizeName(t.by) });
    }
    this.queue = queue;
    this.cur = queue.some((t) => t.key === d?.cur) ? d.cur : 0;
    const playing = !!d?.playing && !!this.cur;
    this.set((num(d?.pos) ?? 0) + (playing ? Math.max(0, Math.min(60, elapsed)) : 0), playing);
    this.by = d?.by ? sanitizeName(d.by) : '';
    this.ended = !!d?.ended;
    if (Number.isInteger(d?.seq)) this.seq = Math.max(this.seq, d.seq); // khách bỏ qua trạng thái có số nhỏ hơn số đã nhận
    this.nextKey = Math.max(Number.isInteger(d?.nextKey) ? d.nextKey : 1, ...queue.map((t) => t.key + 1));
    this.notify();
  }

  stateFor(slot: number): WatchState {
    return {
      game: 'wt', k: 'st', seq: this.seq, code: this.code, mySlot: slot,
      people: this.people.map((p) => ({ ...p })), queue: this.queue.map((t) => ({ ...t })),
      cur: this.cur, playing: this.playing, pos: this.position(), by: this.by,
    };
  }
}
