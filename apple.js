// =============================================================
// LES ABONNEMENTS DANS L'APPLI IPHONE (achats intégrés Apple, "StoreKit 2")
// L'iPhone paie avec le compte Apple de la personne, puis la page nous envoie la "preuve d'achat"
// (un texte signé par Apple). On vérifie la signature avec le certificat racine d'Apple : impossible
// de fabriquer une fausse preuve. Ensuite Apple nous prévient tout seul des renouvellements,
// annulations et remboursements (les "notifications du serveur App Store", adresse /api/apple/notifications).
// Aucune clé secrète n'est nécessaire.
// =============================================================
import { SignedDataVerifier, Environment, NotificationTypeV2, OfferType } from "@apple/app-store-server-library";

export const APPLE_PRODUCT_ID = "app.buddycoach.buddy.premium.monthly";
const BUNDLE_ID = "app.buddycoach.buddy";
const APP_APPLE_ID = 6821380691;

// Le certificat racine "Apple Root CA - G3" (www.apple.com/certificateauthority), empreinte SHA-256
// 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
const APPLE_ROOT_G3 = Buffer.from(
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==",
  "base64",
);

// Deux vérificateurs : les vrais achats ("Production") et les achats de test ("Sandbox" : TestFlight
// et l'équipe d'Apple qui vérifie l'appli — Apple demande que le serveur accepte aussi ces achats-là).
const verifiers = [
  new SignedDataVerifier([APPLE_ROOT_G3], false, Environment.PRODUCTION, BUNDLE_ID, APP_APPLE_ID),
  new SignedDataVerifier([APPLE_ROOT_G3], false, Environment.SANDBOX, BUNDLE_ID),
];
async function verify(method, signed) {
  let lastError;
  for (const verifier of verifiers) {
    try {
      return await verifier[method](signed);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

// Une transaction vérifiée → ce qu'on range dans le profil (mêmes colonnes que pour Stripe)
function stateFrom(transaction, renewal) {
  const expires = transaction.expiresDate ? new Date(transaction.expiresDate) : null;
  const active = !transaction.revocationDate && expires && expires > new Date();
  const trial = active && transaction.offerType === OfferType.INTRODUCTORY_OFFER;
  return {
    plan: active ? "premium" : "free",
    subscription_status: transaction.revocationDate ? "canceled" : active ? (trial ? "trialing" : "active") : "canceled",
    trial_ends_at: trial ? expires.toISOString() : null,
    premium_until: expires ? expires.toISOString() : null,
    // autoRenewStatus 0 = la personne a coupé le renouvellement (Premium jusqu'à la fin de la période)
    cancel_at_period_end: renewal ? renewal.autoRenewStatus === 0 : false,
    store: "apple",
    apple_original_transaction_id: String(transaction.originalTransactionId),
  };
}

// La page envoie la preuve d'un achat (ou d'une restauration) : on la vérifie et on active Premium
export async function applePurchase({ userId, jws, supabase, saveProfile }) {
  const transaction = await verify("verifyAndDecodeTransaction", jws);
  if (transaction.productId !== APPLE_PRODUCT_ID) throw new Error("produit inconnu : " + transaction.productId);
  const state = stateFrom(transaction);
  // Un abonnement Apple appartient à UN compte Buddy : s'il était rangé sur un autre compte
  // (même identifiant Apple, autre compte Buddy), il passe sur celui qui vient de l'acheter / restaurer.
  const { error } = await supabase.from("profiles")
    .update({ store: null, apple_original_transaction_id: null, plan: "free", subscription_status: "canceled" })
    .eq("apple_original_transaction_id", state.apple_original_transaction_id).neq("user_id", userId);
  if (error) throw error;
  await saveProfile(userId, { ...state, plan_chosen_at: new Date().toISOString() });
  console.log(`🍏 Abonnement Apple : ${state.subscription_status} jusqu'au ${state.premium_until?.slice(0, 10)}`);
  return state;
}

// Apple nous prévient (renouvellement, annulation, remboursement, échec de paiement…)
export async function appleNotification({ signedPayload, supabase }) {
  const notification = await verify("verifyAndDecodeNotification", signedPayload);
  const data = notification.data || {};
  if (notification.notificationType === NotificationTypeV2.TEST || !data.signedTransactionInfo) {
    console.log("🍏 Notification Apple de test reçue");
    return;
  }
  const transaction = await verify("verifyAndDecodeTransaction", data.signedTransactionInfo);
  const renewal = data.signedRenewalInfo ? await verify("verifyAndDecodeRenewalInfo", data.signedRenewalInfo) : null;
  const state = stateFrom(transaction, renewal);
  // Échec de paiement mais Apple réessaie (période de grâce) : Premium reste actif
  if (notification.notificationType === NotificationTypeV2.DID_FAIL_TO_RENEW && renewal?.gracePeriodExpiresDate > Date.now()) {
    Object.assign(state, { plan: "premium", subscription_status: "past_due", premium_until: new Date(renewal.gracePeriodExpiresDate).toISOString() });
  }
  const { data: rows, error } = await supabase.from("profiles")
    .update({ ...state, updated_at: new Date().toISOString() })
    .eq("apple_original_transaction_id", state.apple_original_transaction_id).select("user_id");
  if (error) throw error;
  console.log(`🍏 Notification Apple ${notification.notificationType} : ${state.subscription_status} (${rows?.length || 0} compte)`);
}

// Filet de sécurité si une notification d'Apple s'est perdue : un abonnement Apple dont la date
// est dépassée depuis plus d'un jour n'est plus Premium.
export function appleExpired(profile) {
  if (profile?.store !== "apple" || !profile.premium_until) return false;
  return profile.plan === "premium" && Date.now() - new Date(profile.premium_until).getTime() > 24 * 3600 * 1000;
}
