// config.js
// Paramètres publics du projet Supabase.
// La clé "publishable" est faite pour être dans l'appli : la sécurité vient des règles RLS du schéma.
// Ne jamais mettre ici la clé secrète (sb_secret_...) ni la clé service_role.

export const SUPABASE_URL = 'https://inxhlgeegtspzljypigw.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_AgMJZZog8msT5WVkLSszgQ_Vg6E9uMI';

// Clé publique des notifications (VAPID). Vide = notifications désactivées sur la page « En direct ».
// La clé privée correspondante est uniquement dans Supabase (Edge Functions > Secrets).
export const VAPID_PUBLIC_KEY = ''; // APPLI DE TEST : notifications désactivées pour l'instant

// APPLI DE TEST : projet Supabase séparé, jamais celui de l'appli réelle.
