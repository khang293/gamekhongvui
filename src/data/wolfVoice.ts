// Thoại trong phòng Ma Sói: mỗi cặp người bật thoại nối thẳng với nhau bằng WebRTC (tiếng không qua máy chủ).
// Luật "ai được nghe ai" được chặn ở cả hai đầu: bên nói chỉ gửi tiếng cho người được phép (replaceTrack),
// bên nghe tắt loa với người không được phép. Tắt mic thì không gửi gì, nên phòng đông vẫn nhẹ máy.
// Không dùng máy chủ trung chuyển (TURN): một số mạng 4G hay mạng công ty sẽ không nối được với nhau.
import type { Rtc } from './wolfNet';
import type { WState } from './wolfGame';

const ICE: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const GATHER_MS = 2500;
const RETRY_MS = 4000;
const MAX_BITRATE = 24000;
/** Phòng đông hơn số này thì vào thoại với mic tắt sẵn: chỉ người đang nói mới phải gửi tiếng. */
export const OPEN_MIC_MAX = 8;

interface Link {
  slot: number; vid: number; pc: RTCPeerConnection; audio: HTMLAudioElement;
  sender: RTCRtpSender | null; sending: boolean; retry: number; tries: number;
}
export interface VoiceHooks {
  /** gửi lời bắt tay cho một ghế qua phòng chơi */
  signal(peer: number, v: number, to: number, kind: 'offer' | 'answer', sdp: string): void;
  /** báo phiên thoại của mình (0 = tắt) */
  announce(vid: number): void;
  onChange(): void;
}

export class WolfVoice {
  vid = 0;
  micOn = false;
  private mic: MediaStreamTrack | null = null;
  private links = new Map<number, Link>();
  private st: WState | null = null;
  private starting = false;
  private box: HTMLElement | null = null;

  constructor(private hooks: VoiceHooks) {}
  static supported() { return typeof RTCPeerConnection !== 'undefined' && !!navigator.mediaDevices?.getUserMedia; }
  get on() { return this.vid > 0; }

  /** Bật thoại (phải gọi từ cú bấm của người dùng để được xin mic và phát tiếng). */
  async start(state: WState): Promise<void> {
    if (this.on || this.starting) return;
    this.starting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      this.mic = stream.getAudioTracks()[0];
      this.vid = 1 + Math.floor(Math.random() * 1e8);
      this.micOn = state.players.length <= OPEN_MIC_MAX;
      this.box = document.createElement('div');
      this.box.hidden = true;
      document.body.appendChild(this.box);
      this.st = state;
      this.hooks.announce(this.vid);
      this.sync(state);
    } finally { this.starting = false; }
  }
  stop() {
    if (!this.on) return;
    for (const slot of [...this.links.keys()]) this.drop(slot);
    this.mic?.stop(); this.mic = null;
    this.box?.remove(); this.box = null;
    this.vid = 0; this.micOn = false;
    this.hooks.announce(0);
    this.hooks.onChange();
  }
  setMic(on: boolean) { this.micOn = on; this.gate(); this.hooks.onChange(); }
  /** Nối lại sau khi mất kết nối phòng: báo lại phiên thoại. */
  rejoin() {
    if (!this.on) return;
    for (const slot of [...this.links.keys()]) this.drop(slot);
    this.hooks.announce(this.vid);
  }

  /** Gọi mỗi khi có trạng thái mới: mở/đóng kết nối và áp luật ai nghe ai. */
  sync(state: WState) {
    this.st = state;
    if (!this.on) return;
    const want = new Map(state.players.filter((p) => p.slot !== state.mySlot && p.voice && p.online).map((p) => [p.slot, p.voice]));
    for (const [slot, l] of this.links) if (want.get(slot) !== l.vid) this.drop(slot);
    // người có số ghế nhỏ hơn gọi trước, để hai bên không gọi chồng nhau
    for (const [slot, vid] of want) if (!this.links.has(slot) && state.mySlot < slot) void this.call(slot, vid);
    this.gate();
  }
  private gate() {
    const s = this.st;
    if (!s) return;
    for (const l of this.links.values()) {
      const send = this.micOn && s.tell.includes(l.slot);
      if (l.sender && l.sending !== send) { l.sending = send; l.sender.replaceTrack(send ? this.mic : null).catch(() => { l.sending = !send; }); }
      l.audio.muted = !s.hear.includes(l.slot);
    }
  }

  private link(slot: number, vid: number): Link {
    this.drop(slot);
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const audio = document.createElement('audio');
    audio.autoplay = true; audio.setAttribute('playsinline', ''); audio.muted = true;
    this.box?.appendChild(audio);
    const l: Link = { slot, vid, pc, audio, sender: null, sending: false, retry: 0, tries: 0 };
    this.links.set(slot, l);
    pc.ontrack = (e) => { audio.srcObject = e.streams[0] || new MediaStream([e.track]); audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => {
      if (this.links.get(slot) !== l) return;
      this.hooks.onChange();
      if (pc.connectionState === 'failed' && this.st && this.st.mySlot < slot && l.tries < 3 && !l.retry) {
        l.retry = window.setTimeout(() => { if (this.links.get(slot) === l) void this.call(slot, vid, l.tries + 1); }, RETRY_MS);
      }
    };
    return l;
  }
  private drop(slot: number) {
    const l = this.links.get(slot);
    if (!l) return;
    this.links.delete(slot);
    clearTimeout(l.retry);
    l.audio.srcObject = null; l.audio.remove();
    l.pc.close();
  }
  /** Chờ gom xong địa chỉ mạng rồi mới gửi một lần, để không dồn nhiều tin vào phòng. */
  private gathered(pc: RTCPeerConnection) {
    return new Promise<void>((done) => {
      if (pc.iceGatheringState === 'complete') return done();
      const t = setTimeout(done, GATHER_MS);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); done(); } });
    });
  }
  private async limit(sender: RTCRtpSender) {
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) return;
      p.encodings[0].maxBitrate = MAX_BITRATE;
      await sender.setParameters(p);
    } catch {}
  }
  private async call(slot: number, vid: number, tries = 0) {
    const l = this.link(slot, vid), mine = this.vid;
    l.tries = tries;
    try {
      l.sender = l.pc.addTransceiver('audio', { direction: 'sendrecv', streams: [new MediaStream()] }).sender;
      await l.pc.setLocalDescription(await l.pc.createOffer());
      await this.gathered(l.pc);
      if (this.links.get(slot) !== l || this.vid !== mine) return;
      this.hooks.signal(slot, mine, vid, 'offer', l.pc.localDescription!.sdp);
    } catch { if (this.links.get(slot) === l) this.drop(slot); }
  }
  async onSignal(m: Rtc) {
    if (!this.on || m.to !== this.vid) return;
    try {
      if (m.kind === 'offer') {
        const l = this.link(m.from, m.v), mine = this.vid;
        await l.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        const t = l.pc.getTransceivers()[0];
        t.direction = 'sendrecv';
        l.sender = t.sender;
        await l.pc.setLocalDescription(await l.pc.createAnswer());
        await this.gathered(l.pc);
        if (this.links.get(m.from) !== l || this.vid !== mine) return;
        this.hooks.signal(m.from, mine, m.v, 'answer', l.pc.localDescription!.sdp);
        await this.limit(l.sender);
        this.gate();
      } else {
        const l = this.links.get(m.from);
        if (!l || l.vid !== m.v || l.pc.signalingState !== 'have-local-offer') return;
        await l.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        if (l.sender) await this.limit(l.sender);
        this.gate();
      }
    } catch { this.drop(m.from); }
  }

  /** Ghế đang phát ra tiếng (để vẽ viền xanh) và ghế không nối được. */
  status(): { talking: Set<number>; failed: Set<number>; ready: number } {
    const talking = new Set<number>(), failed = new Set<number>();
    let ready = 0;
    for (const l of this.links.values()) {
      if (l.pc.connectionState === 'failed') failed.add(l.slot);
      if (l.pc.connectionState === 'connected') ready++;
      if (l.audio.muted) continue;
      const src = l.pc.getReceivers()[0]?.getSynchronizationSources?.()[0];
      if (src && (src.audioLevel || 0) > 0.02) talking.add(l.slot);
    }
    return { talking, failed, ready };
  }
  /** cho bài thử */
  peers() { return [...this.links.values()]; }
}
