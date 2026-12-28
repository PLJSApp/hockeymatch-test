// Diagnostic : quels scripts SQL sont installés sur le serveur de test ? (clé publique seulement)
const BASE = 'https://pljsapp.github.io/hockeymatch-test/';
const cfg = await (await fetch(BASE + 'config.js?' + Date.now())).text();
const url = cfg.match(/SUPABASE_URL\s*=\s*'([^']+)'/)?.[1];
const key = cfg.match(/SUPABASE_KEY\s*=\s*'([^']+)'/)?.[1];
const probe = async (fn, args, script) => {
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const t = await r.text();
  console.log(`${script.padEnd(20)} ${fn.padEnd(22)} ${r.status} ${r.status < 300 ? 'installé' : t.slice(0, 120)}`);
};
await probe('hmm_club_du_code', { p_code: 'X' }, 'clubs.sql');
await probe('hmm_invitation', { p_code: 'ZZZZZZ' }, 'prevus.sql');
await probe('hmm_now', {}, 'duo.sql');
await probe('hmm_est_anonyme', {}, 'invite-anonyme.sql');
