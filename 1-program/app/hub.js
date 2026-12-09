// The game-session hub behind port/rt/api_anet.c: it keeps the list of sessions and players and passes messages between
// them. One copy of this runs for a whole game: in the hosting player's page (p2p.js), or in relay.mjs.
//   const hub = DrHub.create(log);  const cl = hub.client(send);  cl.line(text);  cl.close();
'use strict';
globalThis.DrHub = {
  create(log = () => {}) {
    const sessions = new Map();   // id -> { id, desc, members, players: id -> {name, owner}, next, host }
    let ids = 0;
    const SESSLEN = 95;           // dp_session_t: karma (our session id) at 15, max players at 17, current at 19, flags at 21

    const unhex = (h) => Uint8Array.from(h.match(/../g) || [], (b) => parseInt(b, 16));
    const hex = (d) => Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
    const u16 = (d, at) => d[at] | d[at + 1] << 8;
    const set16 = (d, at, v) => { d[at] = v & 255; d[at + 1] = v >> 8 & 255; };
    function desc(s) { set16(s.desc, 15, s.id); set16(s.desc, 19, s.players.size); return hex(s.desc); }

    function drop(s, id) {
      if (!s.players.delete(id)) return;
      for (const c of s.members) { c.send(`dG ${id}`); c.send(`dD ${desc(s)}`); }
    }
    function leave(cl) {
      const s = cl.session; if (!s) return;
      cl.session = null; s.members.delete(cl);
      for (const [id, p] of [...s.players]) if (p.owner === cl) drop(s, id);
      if (cl === s.host) { for (const c of s.members) { c.send('dL'); c.session = null; } s.members.clear(); }
      if (!s.members.size) { sessions.delete(s.id); log(`session ${s.id}: closed`); }
    }
    function enter(cl, s) {
      cl.session = s; s.members.add(cl);
      cl.send(`dO ${desc(s)}`);
      for (const [id, p] of s.players) cl.send(`dA ${id} 0 ${p.name}`);
    }
    // to = 0: everyone else
    const deliver = (s, from, to, text) => {
      const owner = to ? s.players.get(to)?.owner : null;
      for (const c of s.members) if (to ? c === owner : c !== from) c.send(text);
    };

    function line(cl, t) {
      const f = t.split(' '), s = cl.session;
      if (f[0] === 'DL') {
        for (const x of sessions.values()) cl.send(`dS ${desc(x)}`);
        cl.send('dE');
      } else if (f[0] === 'DC') {
        leave(cl);
        const d = unhex(f[1] || ''); if (d.length !== SESSLEN) return cl.send('dF');
        d[21] &= ~1;
        const x = { id: ++ids, desc: d, members: new Set(), players: new Map(), next: 2, host: cl };
        sessions.set(x.id, x);
        log(`session ${x.id}: created`);
        enter(cl, x);
      } else if (f[0] === 'DJ') {
        leave(cl);
        const x = sessions.get(Number(f[1]));
        const max = x ? u16(x.desc, 17) : 0;
        if (!x || max && x.players.size >= max) return cl.send('dF');   // whether it still takes players is the game's call
        log(`session ${x.id}: join (flags ${x.desc[21]}, ${x.players.size}/${max} players)`);
        enter(cl, x);
      } else if (f[0] === 'DQ') {
        for (const [id, p] of sessions.get(Number(f[1]))?.players || []) cl.send(`dR ${id} ${p.name}`);
        cl.send('dQ');
      } else if (!s) {
        return;
      } else if (f[0] === 'DP') {
        const id = s.next++, name = f[1] || '';
        s.players.set(id, { name, owner: cl });
        cl.send(`dI ${id}`);
        for (const c of s.members) { c.send(`dA ${id} ${c === cl ? 1 : 0} ${name}`); c.send(`dD ${desc(s)}`); }
      } else if (f[0] === 'DK') {
        drop(s, Number(f[1]));
      } else if (f[0] === 'DD') {
        const d = unhex(f[1] || ''); if (d.length !== SESSLEN) return;
        s.desc = d; const h = desc(s);
        for (const c of s.members) if (c !== cl) c.send(`dD ${h}`);
      } else if (f[0] === 'DM') {
        deliver(s, cl, Number(f[2]), `dM ${f[1]} ${f[2]} ${f[3] || ''}`);
      } else if (f[0] === 'DB') {   // player data: id key to total offset hex
        deliver(s, cl, Number(f[3]), `dB ${f[1]} ${f[2]} ${f[4]} ${f[5]} ${f[6]}`);
      } else if (f[0] === 'DX') {
        leave(cl);
      }
    }

    return {
      client(send) {
        const cl = { send, session: null };
        return { line: (t) => line(cl, t), close: () => leave(cl) };
      },
    };
  },
};
