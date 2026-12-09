// Player-to-player multiplayer over WebRTC: no game server. The hosting player's page runs the session hub (hub.js);
// every other player connects straight to it. The two sides exchange one invite code and one reply code by hand.
// Same network: nothing else is contacted. Over the internet a public STUN server is asked for this side's address
// while connecting (only if the player ticks that box); game traffic still goes directly between the players.
'use strict';
globalThis.DrP2P = (() => {
  const STUN = [{ urls: 'stun:stun.l.google.com:19302' }];
  const hub = DrHub.create((t) => console.log('[hub]', t));
  let guest = null;            // joined another player's game: the open data channel
  let pending = null;          // hosting: the connection waiting for its reply code

  const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
  async function pipe(bytes, stream) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
  }
  async function encode(desc) {
    const raw = new TextEncoder().encode(JSON.stringify({ t: desc.type, s: desc.sdp }));
    return 'DR1.' + b64(await pipe(raw, new CompressionStream('deflate-raw')));
  }
  async function decode(code, type) {
    const text = code.replace(/\s+/g, '');
    if (!text.startsWith('DR1.')) throw new Error('That is not a Dark Reign code.');
    const d = JSON.parse(new TextDecoder().decode(await pipe(unb64(text.slice(4)), new DecompressionStream('deflate-raw'))));
    if (d.t !== type) throw new Error(type === 'offer' ? 'That is a reply code; an invite code is needed here.' : 'That is an invite code; the reply code is needed here.');
    return { type: d.t, sdp: d.s };
  }
  // all addresses must be in the code, so wait until the browser has gathered them (or 8 s)
  function gathered(pc) {
    return new Promise((ok) => {
      if (pc.iceGatheringState === 'complete') return ok();
      const timer = setTimeout(ok, 8000);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); ok(); } });
    });
  }
  function watch(pc, onState) {
    pc.addEventListener('connectionstatechange', () => onState(pc.connectionState));
  }

  return {
    // host, step 1: an invite code for one more player
    async invite(internet, onState) {
      const pc = new RTCPeerConnection({ iceServers: internet ? STUN : [] });
      const ch = pc.createDataChannel('dr', { ordered: true });
      watch(pc, onState);
      ch.onopen = () => {
        const cl = hub.client((t) => { if (ch.readyState === 'open') ch.send(t); });
        ch.onmessage = (ev) => cl.line(ev.data);
        ch.onclose = () => cl.close();
        onState('open');
      };
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      pending = pc;
      return encode(pc.localDescription);
    },
    // host, step 2
    async accept(reply) {
      if (!pending) throw new Error('Make an invite code first.');
      await pending.setRemoteDescription(await decode(reply, 'answer'));
      pending = null;
    },
    // joining player: takes the invite, returns the reply code to send back
    async join(invite, internet, onState) {
      const offer = await decode(invite, 'offer');
      const pc = new RTCPeerConnection({ iceServers: internet ? STUN : [] });
      watch(pc, onState);
      pc.ondatachannel = (ev) => {
        const ch = ev.channel;
        ch.onopen = () => { guest = ch; onState('open'); };
      };
      await pc.setRemoteDescription(offer);
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      return encode(pc.localDescription);
    },
    // what the game connects to: the host's hub over the channel when joined, else the hub in this page
    socket() {
      const sock = { onopen: null, onclose: null, onmessage: null, send: null };
      if (guest) {
        guest.onmessage = (ev) => sock.onmessage?.(ev);
        guest.onclose = () => sock.onclose?.();
        sock.send = (t) => { if (guest.readyState === 'open') guest.send(t); };
      } else {
        const cl = hub.client((t) => setTimeout(() => sock.onmessage?.({ data: t }), 0));
        sock.send = (t) => cl.line(t);
      }
      setTimeout(() => sock.onopen?.(), 0);
      return sock;
    },
  };
})();
