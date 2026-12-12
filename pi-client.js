// Frontend glue for HaYAT. Runs inside Pi Browser, where window.Pi exists.
// Add to your page first:  <script src="https://sdk.minepi.com/pi-sdk.js"></script>
// sandbox:true while testing; set it to false only when your app is configured for Mainnet.
Pi.init({ version: '2.0', sandbox: true });

const api = (path, body) =>
  fetch(path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(r => r.json());

// Called by Pi when an earlier payment was left unfinished.
const onIncompletePaymentFound = payment => api('/api/payments/incomplete', { payment });

export async function signIn() {
  const auth = await Pi.authenticate(['username', 'payments'], onIncompletePaymentFound);
  return api('/api/auth/signin', { accessToken: auth.accessToken }); // server verifies it with Pi
}

// items: [{ productId, qty }]. Prices are NOT sent: the server calculates the total.
export async function payForCart(items) {
  const order = await api('/api/orders', { items });
  if (order.error) throw new Error(order.error);
  return new Promise((resolve, reject) => {
    Pi.createPayment(
      { amount: order.amount, memo: order.memo, metadata: { orderId: order.orderId } },
      {
        onReadyForServerApproval: id => api('/api/payments/approve', { paymentId: id }),
        onReadyForServerCompletion: (id, txid) => api('/api/payments/complete', { paymentId: id, txid }).then(() => resolve(order)),
        onCancel: id => { api('/api/payments/cancel', { paymentId: id }); reject(new Error('cancelled')); },
        onError: err => reject(err),
      });
  });
}
