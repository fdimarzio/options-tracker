// api/_lib/etradeAuthorizeUrl.js
// The link the user opens to approve the app at E*TRADE.
//
// OAuth request tokens are base64-like and can contain "+", "/" and "=". They MUST be
// URL-encoded inside a query string: an unencoded "+" is read by the receiving server as a
// SPACE, so E*TRADE gets a different token from the one it issued.
export function buildEtradeAuthorizeUrl(consumerKey, requestToken) {
  return `https://us.etrade.com/e/t/etws/authorize?key=${encodeURIComponent(consumerKey)}&token=${encodeURIComponent(requestToken)}`;
}
