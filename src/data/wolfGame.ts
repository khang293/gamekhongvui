// Luật Ma Sói. Chạy trên máy chủ phòng: giữ vai bí mật, chia đêm/ngày, đếm giờ, đếm phiếu, xét thắng thua
// và quyết định ai được nhắn, được nghe ai. Mỗi người chỉ nhận phần trạng thái mình được biết (stateFor).
// File này không phụ thuộc mạng hay giao diện nên chạy thử được bằng đồng hồ giả.
import { cleanChat, sanitizeName, realClock, type Clock } from './net/room';

export const MIN_PLAYERS = 6;
export const MAX_PLAYERS = 15;
export const DAY_CHOICES = [60, 120, 180, 300];
export const SAY_GAP_MS = 700;
export const TIMES = { roles: 15000, cupid: 30000, night: 45000, nightMin: 10000, witch: 25000, dawn: 7000, hunter: 25000, vote: 45000, verdict: 7000 };

export type Role = 'wolf' | 'villager' | 'seer' | 'guard' | 'witch' | 'hunter' | 'cupid';
export type Phase = 'lobby' | 'roles' | 'cupid' | 'night' | 'witch' | 'dawn' | 'hunter' | 'day' | 'vote' | 'verdict' | 'over';
export type Winner = '' | 'village' | 'wolves' | 'lovers';
export type NewsKind = '' | 'dawn' | 'quiet' | 'hang' | 'tie' | 'shot' | 'noshot';
export interface WSettings { day: number; guard: boolean; witch: boolean; hunter: boolean; cupid: boolean }
export interface WPlayer { slot: number; name: string; online: boolean; alive: boolean; voice: number; ready: boolean; role: Role | '' }
export interface WState {
  game: 'ms'; k: 'st'; seq: number; code: string; phase: Phase; day: number; ms: number | null; mySlot: number; settings: WSettings;
  players: WPlayer[];                  // role chỉ có khi mình được biết
  lover: number;                       // người yêu của mình, -1 nếu không có
  seen: { slot: number; wolf: boolean }[]; // kết quả soi (Tiên tri)
  heal: boolean; poison: boolean;      // bình thuốc còn lại (Phù thủy)
  victim: number;                      // người bị cắn đêm nay (chỉ Phù thủy, lúc còn bình cứu)
  lastGuard: number;
  picked: number;                      // việc mình đã chọn trong pha này
  votes: [number, number][];           // [người bỏ, người bị bỏ]
  news: { kind: NewsKind; dead: number[] };
  winner: Winner; hunter: number;
  tell: number[]; hear: number[];      // thoại: được gửi tiếng cho ai, được nghe ai
  chat: 'all' | 'wolf' | 'dead' | '';  // mình đang nhắn kênh nào
}
export type SysCode = 'join' | 'leave' | 'night' | 'day' | 'vote' | 'lovers';
export interface WLog { game: 'ms'; k: 'log'; kind: 'chat' | 'wolf' | 'dead' | 'sys'; slot: number; name: string; text: string; code: SysCode | ''; n?: number; old?: boolean; at?: number }

export interface WHooks {
  onState(): void;
  /** to = ghế nhận; không có = tất cả */
  onLog(line: WLog, to?: number[]): void;
}

export const wolfCount = (n: number) => (n >= 14 ? 4 : n >= 9 ? 3 : 2);
/** Bộ vai cho n người theo cài đặt. Phần còn lại là Dân. */
export function roleSet(n: number, s: WSettings): Role[] {
  const out: Role[] = Array<Role>(wolfCount(n)).fill('wolf');
  out.push('seer');
  if (s.guard) out.push('guard');
  if (s.witch) out.push('witch');
  if (s.hunter) out.push('hunter');
  if (s.cupid) out.push('cupid');
  out.length = Math.min(out.length, n);
  while (out.length < n) out.push('villager');
  return out;
}

const int = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

export class WGame {
  settings: WSettings = { day: 120, guard: true, witch: true, hunter: true, cupid: false };
  phase: Phase = 'lobby';
  players: WPlayer[] = [];
  day = 0;
  seq = 0;
  winner: Winner = '';
  lovers: number[] = [];
  heal = true;
  poison = true;
  lastGuard = -1;
  hunter = -1;
  news: { kind: NewsKind; dead: number[] } = { kind: '', dead: [] };
  private seen: { slot: number; wolf: boolean }[] = [];
  private wolfPick = new Map<number, number>();
  private guarded = -1;
  private seerDone = -1;
  private bitten = -1;
  private healed = false;
  private poisoned = -1;
  private witchDone = false;
  private votes = new Map<number, number>();
  private afterHunter: 'day' | 'night' = 'day';
  private deadline = 0;
  private minUntil = 0;
  private stops: (() => void)[] = [];
  private lastSay = new Map<number, number>();

  constructor(private hooks: WHooks, public clock: Clock = realClock, private opts: { code?: string; rng?: () => number } = {}) {}
  private rng() { return (this.opts.rng || Math.random)(); }
  private notify() { this.seq++; this.hooks.onState(); }
  private clearTimers() { for (const s of this.stops.splice(0)) s(); this.deadline = 0; }
  private timer(ms: number, fn: () => void) { this.deadline = this.clock.now() + ms; this.stops.push(this.clock.after(fn, ms)); }
  player(slot: number) { return this.players.find((p) => p.slot === slot); }
  private alive() { return this.players.filter((p) => p.alive); }
  private wolves() { return this.players.filter((p) => p.role === 'wolf'); }
  private holder(role: Role) { return this.players.find((p) => p.role === role); }
  running() { return this.phase !== 'lobby' && this.phase !== 'over'; }

  private sys(code: SysCode, slot = -1, text = '', to?: number[]) {
    this.hooks.onLog({ game: 'ms', k: 'log', kind: 'sys', slot, name: this.player(slot)?.name || '', text, code }, to);
  }

  // ---------- người chơi ----------
  join(slot: number, name: string) {
    if (this.player(slot) || this.running()) return;
    this.players.push({ slot, name: sanitizeName(name), online: true, alive: true, voice: 0, ready: false, role: '' });
    this.players.sort((a, b) => a.slot - b.slot);
    this.sys('join', slot);
    this.notify();
  }
  leave(slot: number) {
    const p = this.player(slot);
    if (!p) return;
    if (this.running()) { this.markOnline(slot, false); return; } // đang chơi thì giữ chỗ trong ván
    this.sys('leave', slot);
    this.players = this.players.filter((x) => x !== p);
    this.notify();
  }
  markOnline(slot: number, on: boolean) {
    const p = this.player(slot);
    if (!p || p.online === on) return;
    p.online = on;
    if (!on) p.voice = 0;
    this.progress();
    this.notify();
  }

  setSettings(s: Partial<WSettings>) {
    if (this.phase !== 'lobby') return;
    if (DAY_CHOICES.includes(Number(s.day))) this.settings.day = Number(s.day);
    for (const k of ['guard', 'witch', 'hunter', 'cupid'] as const) if (typeof s[k] === 'boolean') this.settings[k] = s[k] as boolean;
    this.notify();
  }

  // ---------- ván ----------
  start(): boolean {
    if (this.phase !== 'lobby' && this.phase !== 'over') return false;
    this.players = this.players.filter((p) => p.online);
    const n = this.players.length;
    if (n < MIN_PLAYERS || n > MAX_PLAYERS) { this.notify(); return false; }
    const roles = roleSet(n, this.settings);
    for (let i = roles.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [roles[i], roles[j]] = [roles[j], roles[i]]; }
    this.players.forEach((p, i) => Object.assign(p, { role: roles[i], alive: true, ready: false }));
    this.day = 0; this.winner = ''; this.lovers = []; this.heal = true; this.poison = true; this.lastGuard = -1; this.hunter = -1;
    this.seen = []; this.news = { kind: '', dead: [] };
    this.enter('roles');
    this.timer(TIMES.roles, () => this.endRoles());
    this.notify();
    return true;
  }
  backToLobby() {
    if (this.phase !== 'over') return;
    this.enter('lobby');
    this.players = this.players.filter((p) => p.online);
    for (const p of this.players) Object.assign(p, { role: '', alive: true, ready: false });
    this.winner = ''; this.lovers = []; this.news = { kind: '', dead: [] }; this.day = 0;
    this.notify();
  }
  dispose() { this.clearTimers(); }

  private enter(phase: Phase) {
    this.clearTimers();
    this.phase = phase;
    this.votes.clear();
    for (const p of this.players) p.ready = false;
  }
  private endRoles() {
    if (this.phase !== 'roles') return;
    if (this.holder('cupid')) {
      this.enter('cupid');
      this.timer(TIMES.cupid, () => this.endCupid([]));
      this.notify();
    } else this.startNight();
  }
  private endCupid(pair: number[]) {
    if (this.phase !== 'cupid') return;
    // hết giờ mà chưa ghép thì ghép ngẫu nhiên
    if (pair.length !== 2) {
      const pool = this.players.map((p) => p.slot);
      pair = [0, 1].map(() => pool.splice(Math.floor(this.rng() * pool.length), 1)[0]);
    }
    this.lovers = pair;
    this.sys('lovers', -1, '', pair);
    this.startNight();
  }
  private startNight() {
    this.enter('night');
    this.day++;
    this.wolfPick.clear(); this.guarded = -1; this.seerDone = -1; this.bitten = -1; this.healed = false; this.poisoned = -1; this.witchDone = false;
    this.news = { kind: '', dead: [] };
    this.minUntil = this.clock.now() + TIMES.nightMin;
    this.timer(TIMES.night, () => this.endNight());
    this.stops.push(this.clock.after(() => this.progress(), TIMES.nightMin));
    this.sys('night');
    this.notify();
  }
  private endNight() {
    if (this.phase !== 'night') return;
    // sói chọn theo đa số, hòa thì bốc ngẫu nhiên trong các người đang dẫn
    const count = new Map<number, number>();
    for (const [w, t] of this.wolfPick) if (this.player(w)?.alive) count.set(t, (count.get(t) || 0) + 1);
    const top = Math.max(0, ...count.values());
    const lead = [...count].filter(([, c]) => c === top).map(([t]) => t);
    this.bitten = lead.length ? lead[Math.floor(this.rng() * lead.length)] : -1;
    this.lastGuard = this.guarded;
    const witch = this.holder('witch');
    if (!witch) return this.dawn();
    this.enter('witch');
    const acts = witch.alive && witch.online && (this.poison || (this.heal && this.bitten >= 0));
    // Phù thủy đã chết hay hết thuốc thì vẫn chờ một lúc, để không ai đoán được
    if (acts) this.timer(TIMES.witch, () => this.dawn());
    else this.timer(5000 + Math.floor(this.rng() * 6000), () => this.dawn());
    this.notify();
  }
  private dawn() {
    if (this.phase !== 'night' && this.phase !== 'witch') return;
    const dead: number[] = [];
    if (this.bitten >= 0 && this.bitten !== this.guarded && !this.healed) dead.push(this.bitten);
    if (this.poisoned >= 0 && !dead.includes(this.poisoned)) dead.push(this.poisoned);
    const gone = this.kill(dead, this.poisoned);
    this.news = { kind: gone.length ? 'dawn' : 'quiet', dead: gone };
    this.afterHunter = 'day';
    this.enter('dawn');
    this.timer(TIMES.dawn, () => this.settle());
    this.notify();
  }
  /** Cho các ghế này chết, kéo theo người yêu. Thợ săn chết (không phải do độc) thì được bắn. */
  private kill(slots: number[], poisoned = -1): number[] {
    const gone: number[] = [];
    const queue = slots.slice();
    while (queue.length) {
      const s = queue.shift()!;
      const p = this.player(s);
      if (!p?.alive) continue;
      p.alive = false; gone.push(s);
      if (p.role === 'hunter' && s !== poisoned) this.hunter = s;
      if (this.lovers.includes(s)) queue.push(this.lovers.find((x) => x !== s)!);
    }
    return gone;
  }
  /** Sau khi công bố người chết: Thợ săn bắn (nếu có), xét thắng thua rồi sang pha tiếp theo. */
  private settle() {
    if (this.hunter >= 0 && this.alive().length) {
      this.enter('hunter');
      this.timer(TIMES.hunter, () => this.shoot(-1));
      this.notify();
      return;
    }
    this.hunter = -1;
    const w = this.judge();
    if (w) return this.finish(w);
    if (this.afterHunter === 'night') return this.startNight();
    this.enter('day');
    this.timer(this.settings.day * 1000, () => this.startVote());
    this.sys('day');
    this.notify();
  }
  private shoot(target: number) {
    if (this.phase !== 'hunter') return;
    this.hunter = -1;
    const gone = target >= 0 ? this.kill([target]) : [];
    this.news = { kind: gone.length ? 'shot' : 'noshot', dead: gone };
    this.enter('dawn');
    this.timer(TIMES.dawn, () => this.settle());
    this.notify();
  }
  private startVote() {
    if (this.phase !== 'day') return;
    this.enter('vote');
    this.timer(TIMES.vote, () => this.endVote());
    this.sys('vote');
    this.notify();
  }
  private endVote() {
    if (this.phase !== 'vote') return;
    const count = new Map<number, number>();
    for (const [, t] of this.votes) if (t >= 0) count.set(t, (count.get(t) || 0) + 1);
    const top = Math.max(0, ...count.values());
    const lead = [...count].filter(([, c]) => c === top).map(([t]) => t);
    const last = [...this.votes];
    const gone = lead.length === 1 ? this.kill(lead) : [];
    this.news = { kind: gone.length ? 'hang' : 'tie', dead: gone };
    this.afterHunter = 'night';
    this.enter('verdict');
    for (const [a, b] of last) this.votes.set(a, b); // giữ phiếu để mọi người còn xem
    this.timer(TIMES.verdict, () => this.settle());
    this.notify();
  }
  private judge(): Winner {
    const alive = this.alive();
    const wolves = alive.filter((p) => p.role === 'wolf').length;
    // đôi tình nhân khác phe sống tới cuối thì thắng riêng
    if (alive.length === 2 && alive.every((p) => this.lovers.includes(p.slot)) && wolves === 1) return 'lovers';
    if (!wolves) return 'village';
    if (wolves >= alive.length - wolves) return 'wolves';
    return '';
  }
  private finish(w: Winner) {
    this.enter('over');
    this.winner = w;
    this.hunter = -1;
    this.notify();
  }

  /** Mọi người cần làm đã làm xong thì sang pha tiếp, khỏi chờ hết giờ. */
  private progress() {
    const waiting = (list: WPlayer[], done: (p: WPlayer) => boolean) => list.filter((p) => p.online).every(done);
    if (this.phase === 'roles') {
      if (waiting(this.players, (p) => p.ready)) this.endRoles();
    } else if (this.phase === 'night') {
      if (this.clock.now() < this.minUntil) return;
      const wolves = this.alive().filter((p) => p.role === 'wolf' && p.online);
      const picks = new Set(wolves.map((p) => this.wolfPick.get(p.slot)));
      if (wolves.length && (picks.size !== 1 || picks.has(undefined))) return;
      const seer = this.holder('seer'), guard = this.holder('guard');
      if (seer?.alive && seer.online && this.seerDone < 0) return;
      if (guard?.alive && guard.online && this.guarded < 0) return;
      this.endNight();
    } else if (this.phase === 'witch') {
      if (this.witchDone) this.dawn();
    } else if (this.phase === 'day') {
      const alive = this.alive().filter((p) => p.online);
      if (alive.length && alive.every((p) => p.ready)) this.startVote();
    } else if (this.phase === 'vote') {
      const alive = this.alive().filter((p) => p.online);
      if (alive.length && alive.every((p) => this.votes.has(p.slot))) this.endVote();
    }
  }

  /** Ý định của một người. Luôn kiểm tra lại, không tin dữ liệu gửi tới. */
  intent(slot: number, p: any): boolean {
    const me = this.player(slot);
    if (!me || !p || typeof p !== 'object') return false;
    const target = int(p.t, 0, MAX_PLAYERS - 1) ? this.player(p.t) : undefined;
    switch (p.type) {
      case 'say': return this.say(me, p.text);
      case 'voice': {
        const v = int(p.v, 0, 1e9) ? p.v : 0;
        if (me.voice === v) return false;
        me.voice = v; this.notify();
        return true;
      }
      case 'ready':
        if (me.ready || !(this.phase === 'roles' || (this.phase === 'day' && me.alive))) return false;
        me.ready = true; this.progress(); this.notify();
        return true;
      case 'cupid': {
        if (this.phase !== 'cupid' || me.role !== 'cupid') return false;
        const a = this.player(p.a), b = this.player(p.b);
        if (!a || !b || a === b) return false;
        this.endCupid([a.slot, b.slot]);
        return true;
      }
      case 'night': {
        if (this.phase !== 'night' || !me.alive || !target?.alive) return false;
        if (me.role === 'wolf') {
          if (target.role === 'wolf') return false;
          this.wolfPick.set(slot, target.slot);
        } else if (me.role === 'seer') {
          if (this.seerDone >= 0 || target === me) return false;
          this.seerDone = target.slot;
          if (!this.seen.some((x) => x.slot === target.slot)) this.seen.push({ slot: target.slot, wolf: target.role === 'wolf' });
        } else if (me.role === 'guard') {
          if (this.guarded >= 0 || target.slot === this.lastGuard) return false;
          this.guarded = target.slot;
        } else return false;
        this.progress(); this.notify();
        return true;
      }
      case 'witch': {
        if (this.phase !== 'witch' || me.role !== 'witch' || !me.alive || this.witchDone) return false;
        if (p.heal === true && this.heal && this.bitten >= 0) { this.healed = true; this.heal = false; }
        if (this.poison && target?.alive && target !== me) { this.poisoned = target.slot; this.poison = false; }
        this.witchDone = true;
        this.progress();
        return true;
      }
      case 'shoot':
        if (this.phase !== 'hunter' || slot !== this.hunter) return false;
        if (p.t !== -1 && !target?.alive) return false;
        this.shoot(p.t);
        return true;
      case 'vote':
        if (this.phase !== 'vote' || !me.alive) return false;
        if (p.t !== -1 && (!target?.alive || target === me)) return false;
        this.votes.set(slot, p.t);
        this.progress(); this.notify();
        return true;
      default: return false;
    }
  }

  // ---------- ai nhắn, ai nghe ----------
  /** Lời của a (nói hoặc gõ) có tới được b không. */
  canReach(a: number, b: number): boolean {
    if (a === b) return false;
    const x = this.player(a), y = this.player(b);
    if (!x || !y) return false;
    if (!this.running()) return true;
    if (!x.alive) return !y.alive;              // người chết chỉ nói với người chết
    if (this.phase === 'night') return x.role === 'wolf' && y.alive && y.role === 'wolf';
    if (this.phase === 'roles' || this.phase === 'cupid' || this.phase === 'witch') return false;
    return true;                                 // ban ngày: người sống nói, ai cũng nghe
  }
  private channel(me: WPlayer): WState['chat'] {
    if (!this.running()) return 'all';
    if (!me.alive) return 'dead';
    if (this.phase === 'night') return me.role === 'wolf' ? 'wolf' : '';
    if (this.phase === 'roles' || this.phase === 'cupid' || this.phase === 'witch') return '';
    return 'all';
  }
  private say(me: WPlayer, raw: unknown): boolean {
    const text = cleanChat(raw);
    const ch = this.channel(me);
    if (!text || !ch) return false;
    const t = this.clock.now();
    if (t - (this.lastSay.get(me.slot) ?? -1e9) < SAY_GAP_MS) return false;
    this.lastSay.set(me.slot, t);
    const to = [me.slot, ...this.players.filter((p) => this.canReach(me.slot, p.slot)).map((p) => p.slot)];
    this.hooks.onLog({ game: 'ms', k: 'log', kind: ch === 'all' ? 'chat' : ch, slot: me.slot, name: me.name, text, code: '' }, to);
    return true;
  }

  // ---------- phần mỗi người được biết ----------
  stateFor(slot: number): WState {
    const me = this.player(slot);
    const over = this.phase === 'over';
    const role = me?.role || '';
    const lover = this.lovers.includes(slot) ? this.lovers.find((x) => x !== slot)! : -1;
    const knows = (p: WPlayer) => over || p.slot === slot || (role === 'wolf' && p.role === 'wolf');
    let picked = -1;
    if (this.phase === 'night' && me?.alive) picked = role === 'wolf' ? this.wolfPick.get(slot) ?? -1 : role === 'seer' ? this.seerDone : role === 'guard' ? this.guarded : -1;
    if (this.phase === 'vote' || this.phase === 'verdict') picked = this.votes.get(slot) ?? -1;
    let votes: [number, number][] = [];
    if (this.phase === 'vote' || this.phase === 'verdict') votes = [...this.votes].filter(([, t]) => t >= 0);
    else if (this.phase === 'night' && role === 'wolf') votes = [...this.wolfPick];
    const others = this.players.filter((p) => p.slot !== slot);
    return {
      game: 'ms', k: 'st', seq: this.seq, code: this.opts.code || '', phase: this.phase, day: this.day,
      ms: this.deadline ? Math.max(0, this.deadline - this.clock.now()) : null, mySlot: slot, settings: { ...this.settings },
      players: this.players.map((p) => ({ ...p, role: knows(p) ? p.role : '' })),
      lover, seen: role === 'seer' ? this.seen.map((x) => ({ ...x })) : [],
      heal: role === 'witch' && this.heal, poison: role === 'witch' && this.poison,
      victim: role === 'witch' && !!me?.alive && this.phase === 'witch' && this.heal ? this.bitten : -1,
      lastGuard: role === 'guard' ? this.lastGuard : -1,
      picked, votes, news: { kind: this.news.kind, dead: this.news.dead.slice() },
      winner: this.winner, hunter: this.phase === 'hunter' ? this.hunter : -1,
      tell: others.filter((p) => this.canReach(slot, p.slot)).map((p) => p.slot),
      hear: others.filter((p) => this.canReach(p.slot, slot)).map((p) => p.slot),
      chat: me ? this.channel(me) : '',
    };
  }
}
