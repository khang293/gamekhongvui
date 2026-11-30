// Ném đồ vào nhau trong phòng online: bấm vào ghế người khác, chọn món, cả phòng thấy nó bay qua bàn.
// Đi chung đường với chat (tin đặc biệt "~nem:món:ghế") nên không đổi giao thức phòng; chủ phòng vẫn giới hạn tốc độ như chat.
import { sfx } from '../sfx';

/** Mỗi bàn chơi cho biết ghế nằm ở đâu (số ghế là số ghế thật trong phòng). */
export interface Seats {
  me(): number;
  el(slot: number): Element | null;
  /** người chơi khác vừa bị bấm vào, hoặc null */
  pick(target: Element): number | null;
}

const ITEMS = [
  { icon: '🍅', hit: '💥', sound: 'hit', vi: 'Cà chua', en: 'Tomato', splash: '#e03131' },
  { icon: '🥚', hit: '🍳', sound: 'pop', vi: 'Trứng', en: 'Egg', splash: '#ffd43b' },
  { icon: '👟', hit: '💫', sound: 'hurt', vi: 'Dép', en: 'Shoe', splash: '' },
  { icon: '💣', hit: '💥', sound: 'explode', vi: 'Bom', en: 'Bomb', splash: '#ff922b' },
  { icon: '🌹', hit: '❤️', sound: 'gem', vi: 'Hoa', en: 'Rose', splash: '' },
  { icon: '🍻', hit: '🎉', sound: 'coin', vi: 'Mời bia', en: 'Cheers', splash: '' },
];
export const THROW_GAP_MS = 3000;       // mỗi người 3 giây ném một lần
const ACCEPT_GAP_MS = 2000;             // máy nhận bỏ bớt nếu ai đó cố ném dồn dập
const RE = /^~nem:([0-9]):([0-9])$/;

export function parseThrow(text: string): { item: number; to: number } | null {
  const m = RE.exec(text);
  return m && Number(m[1]) < ITEMS.length ? { item: Number(m[1]), to: Number(m[2]) } : null;
}

const CSS = `
.gk-pick { position: fixed; z-index: 97; width: max-content !important; max-width: none; margin: 0; box-sizing: border-box; display: grid; grid-template-columns: repeat(3, 52px); gap: 4px; padding: 6px; border-radius: 14px; background: #121a2b; border: 1px solid #ffffff44; box-shadow: 0 12px 30px rgba(0,0,0,.5); }
.gk-pick button { border: 0; border-radius: 10px; height: 48px; font-size: 27px; background: #ffffff14; cursor: pointer; }
.gk-pick.wait button { opacity: .35; }
.gk-fly, .gk-hit, .gk-splash { position: fixed; z-index: 96; left: 0; top: 0; pointer-events: none; line-height: 1; width: max-content !important; max-width: none; margin: 0; } /* !important: Tiến lên ép con của main rộng 100% */
.gk-fly { font-size: 34px; } .gk-hit { font-size: 46px; }
.gk-splash { width: 64px !important; height: 64px; border-radius: 46% 54% 60% 40% / 55% 45% 55% 45%; opacity: .75; }
`;

const centre = (el: Element | null) => {
  const r = el?.getBoundingClientRect();
  return r && r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
};

export function mountThrows(lang: 'vi' | 'en', say: (text: string) => void, seats: Seats) {
  if (!document.getElementById('gk-throw-css')) {
    const st = document.createElement('style');
    st.id = 'gk-throw-css'; st.textContent = CSS;
    document.head.appendChild(st);
  }
  const host = () => document.querySelector('main') || document.body; // trong main để còn thấy khi bật toàn màn hình
  const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let menu: HTMLElement | null = null;
  let readyAt = 0;
  const seen = new Map<number, number>();
  const live = new Set<Element>();

  const closeMenu = () => { menu?.remove(); menu = null; };
  function openMenu(slot: number) {
    closeMenu();
    const at = centre(seats.el(slot));
    if (!at) return;
    const box = document.createElement('div');
    box.className = 'gk-pick' + (Date.now() < readyAt ? ' wait' : '');
    ITEMS.forEach((it, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = it.icon; b.title = it[lang]; b.setAttribute('aria-label', it[lang]);
      b.addEventListener('click', () => {
        if (Date.now() < readyAt) return;
        readyAt = Date.now() + THROW_GAP_MS;
        closeMenu();
        say(`~nem:${i}:${slot}`);
      });
      box.appendChild(b);
    });
    host().appendChild(box);
    const w = box.offsetWidth, h = box.offsetHeight;
    box.style.left = Math.max(6, Math.min(innerWidth - w - 6, at.x - w / 2)) + 'px';
    box.style.top = Math.max(6, Math.min(innerHeight - h - 6, at.y + 20)) + 'px';
    menu = box;
    if (box.classList.contains('wait')) setTimeout(() => box.classList.remove('wait'), readyAt - Date.now());
  }
  const onClick = (e: MouseEvent) => {
    const t = e.target as Element;
    if (menu?.contains(t)) return;
    const open = !!menu;
    closeMenu();
    if (open || !t.closest || t.closest('button, a, input, .gk-chat')) return;
    const slot = seats.pick(t);
    if (slot !== null && slot !== seats.me()) openMenu(slot);
  };
  document.addEventListener('click', onClick, true);

  function put(cls: string, text: string, x: number, y: number) {
    const n = document.createElement('div');
    n.className = cls; n.textContent = text; n.setAttribute('aria-hidden', 'true');
    n.style.translate = `calc(${x}px - 50%) calc(${y}px - 50%)`;
    host().appendChild(n); live.add(n);
    return n;
  }
  const drop = (n: Element) => { n.remove(); live.delete(n); };

  function impact(item: number, to: number, x: number, y: number) {
    const it = ITEMS[item];
    sfx.play(it.sound);
    if (it.splash) {
      const s = put('gk-splash', '', x, y);
      s.style.background = it.splash;
      s.animate([{ scale: 0.2, opacity: 0.85 }, { scale: 1.15, opacity: 0.8, offset: 0.2 }, { scale: 1, opacity: 0 }], { duration: 1400, easing: 'ease-out' }).onfinish = () => drop(s);
    }
    const h = put('gk-hit', it.hit, x, y);
    h.animate([{ scale: 0.2, opacity: 0 }, { scale: 1.3, opacity: 1, offset: 0.25 }, { scale: 1, opacity: 1, offset: 0.7 }, { scale: 0.9, opacity: 0 }], { duration: 1100 }).onfinish = () => drop(h);
    // rung ghế bị ném (dùng translate để không đè lên transform sẵn có của ghế)
    if (!still()) seats.el(to)?.animate({ translate: ['0 0', '-7px 0', '6px 0', '-4px 0', '0 0'] }, { duration: 380 });
  }

  return {
    /** from: ghế người ném (do chủ phòng gắn), text đã khớp parseThrow */
    play(from: number, item: number, to: number) {
      if (from === to || Date.now() - (seen.get(from) || 0) < ACCEPT_GAP_MS) return;
      // ghế của mình có thể không hiện (Tiến lên kiểu tính ván ẩn thanh tên): ném vào phía dưới màn hình
      const b = centre(seats.el(to)) || (to === seats.me() && seats.el(from) ? { x: innerWidth / 2, y: innerHeight - 110 } : null);
      if (!b) return; // chưa vào bàn hoặc ghế đó không hiện
      seen.set(from, Date.now());
      if (still()) { impact(item, to, b.x, b.y); return; }
      const a = centre(seats.el(from)) || { x: innerWidth / 2, y: innerHeight + 40 };
      const f = put('gk-fly', ITEMS[item].icon, 0, 0);
      const top = Math.max(20, Math.min(a.y, b.y) - 90);
      const at = (x: number, y: number) => `calc(${x}px - 50%) calc(${y}px - 50%)`;
      sfx.play('swoosh');
      f.animate([
        { translate: at(a.x, a.y), rotate: '0deg', scale: 0.8 },
        { translate: at((a.x + b.x) / 2, top), rotate: '360deg', scale: 1.35, offset: 0.5 },
        { translate: at(b.x, b.y), rotate: '720deg', scale: 1 },
      ], { duration: 750, easing: 'linear' }).onfinish = () => { drop(f); impact(item, to, b.x, b.y); };
    },
    destroy() {
      document.removeEventListener('click', onClick, true);
      closeMenu();
      for (const n of live) n.remove();
      live.clear();
    },
  };
}
