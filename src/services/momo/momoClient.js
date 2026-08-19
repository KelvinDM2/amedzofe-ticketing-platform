// Thin client for the MTN MoMo Collections API (Request to Pay).
//
// IMPORTANT: field names/behaviour below match the Collections API as
// documented at momodeveloper.mtn.com at the time this was written. MTN has
// changed these APIs before (sandbox vs. Ghana production hosts, currency
// codes) -- verify against your actual subscription/API user setup before
// relying on this in production, especially MOMO_BASE_URL and MOMO_CURRENCY.
//
// Required env vars:
//   MOMO_BASE_URL                e.g. https://sandbox.momodeveloper.mtn.com
//   MOMO_SUBSCRIPTION_KEY        Ocp-Apim-Subscription-Key from the developer portal
//   MOMO_API_USER, MOMO_API_KEY  provisioned collection API user/key
//   MOMO_TARGET_ENVIRONMENT      'sandbox' or your production environment name (e.g. 'mtnghana')
//   MOMO_CURRENCY                'EUR' in sandbox, 'GHS' in Ghana production
//   MOMO_CALLBACK_BASE_URL       public base URL MTN can reach for webhooks (e.g. https://api.amedzofe.example)

let cachedToken = null; // { accessToken, expiresAt }

function baseHeaders() {
  return {
    'Ocp-Apim-Subscription-Key': process.env.MOMO_SUBSCRIPTION_KEY,
    'X-Target-Environment': process.env.MOMO_TARGET_ENVIRONMENT || 'sandbox',
  };
}

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.accessToken;
  }

  const basicAuth = Buffer.from(`${process.env.MOMO_API_USER}:${process.env.MOMO_API_KEY}`).toString('base64');
  const res = await fetch(`${process.env.MOMO_BASE_URL}/collection/token/`, {
    method: 'POST',
    headers: {
      ...baseHeaders(),
      Authorization: `Basic ${basicAuth}`,
    },
  });
  if (!res.ok) {
    throw new Error(`MoMo token request failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  cachedToken = {
    accessToken: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) - 60) * 1000,
  };
  return cachedToken.accessToken;
}

// referenceId is OUR generated UUID (becomes payments.provider_reference).
// Returns true once MTN has accepted the request for processing (202) --
// this does NOT mean the payer has approved it yet.
async function requestToPay({ referenceId, amount, externalId, payerMsisdn, payerMessage, payeeNote }) {
  const token = await getAccessToken();
  const callbackUrl = process.env.MOMO_CALLBACK_BASE_URL
    ? `${process.env.MOMO_CALLBACK_BASE_URL}/webhooks/momo/callback/${referenceId}`
    : undefined;

  const res = await fetch(`${process.env.MOMO_BASE_URL}/collection/v1_0/requesttopay`, {
    method: 'POST',
    headers: {
      ...baseHeaders(),
      Authorization: `Bearer ${token}`,
      'X-Reference-Id': referenceId,
      'Content-Type': 'application/json',
      ...(callbackUrl ? { 'X-Callback-Url': callbackUrl } : {}),
    },
    body: JSON.stringify({
      amount: String(amount),
      currency: process.env.MOMO_CURRENCY || 'GHS',
      externalId,
      payer: { partyIdType: 'MSISDN', partyId: payerMsisdn },
      payerMessage: payerMessage || 'Amedzofe Canopy Walkway ticket',
      payeeNote: payeeNote || 'Amedzofe Canopy Walkway ticket',
    }),
  });

  if (res.status !== 202) {
    throw new Error(`MoMo requestToPay rejected: ${res.status} ${await res.text()}`);
  }
  return true;
}

// Returns { status: 'PENDING'|'SUCCESSFUL'|'FAILED', financialTransactionId, reason }
async function getTransactionStatus(referenceId) {
  const token = await getAccessToken();
  const res = await fetch(`${process.env.MOMO_BASE_URL}/collection/v1_0/requesttopay/${referenceId}`, {
    headers: {
      ...baseHeaders(),
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    throw new Error(`MoMo status check failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

module.exports = { requestToPay, getTransactionStatus };
