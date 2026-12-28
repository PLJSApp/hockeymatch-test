// Vérifie sur le vrai serveur de test qu'un compte anonyme SANS invitation est refusé (28/12/2026).
// Utilise seulement la clé publique (publishable) lue dans config.js. Aucune clé secrète.
const BASE = (process.argv[2] || 'https://pljsapp.github.io/hockeymatch-test/').replace(/\/?$/, '/');
const cfg = await (await fetch(BASE + 'config.js?' + Date.now())).text();
const url = cfg.match(/SUPABASE_URL\s*=\s*'([^']+)'/)?.[1];
const key = cfg.match(/SUPABASE_KEY\s*=\s*'([^']+)'/)?.[1];
if (!url || !key) { console.error('config.js illisible'); process.exit(1); }

const essai = async (data) => {
  const r = await fetch(url + '/auth/v1/signup', { method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, anonyme: body?.user?.is_anonymous === true || body?.is_anonymous === true, message: body?.msg || body?.message || body?.error_description || body?.error || '' };
};

const sans = await essai({ display_name: 'Test sans invitation' });
console.log('Sans invitation :', sans.status, sans.anonyme ? 'COMPTE CRÉÉ' : 'refusé', sans.message);
if (/disabled|not enabled/i.test(sans.message)) { console.error('Les connexions anonymes ne sont pas activées dans le projet de test.'); process.exit(1); }
const faux = await essai({ display_name: 'Test fausse invitation', invite_code: 'ZZZZZZ' });
console.log('Fausse invitation :', faux.status, faux.anonyme ? 'COMPTE CRÉÉ' : 'refusé', faux.message);
if (sans.anonyme || faux.anonyme) {
  console.error('ATTENTION : la vérification d\'inscription ne s\'applique pas aux comptes anonymes. Les verrous de la base restent actifs.');
  process.exit(1);
}
console.log('OK : sans invitation valide, aucun compte anonyme n\'est créé.');
