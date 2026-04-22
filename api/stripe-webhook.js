import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const config = { api: { bodyParser: false } };

async function buffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      await buffer(req),
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature failed:', err.message);
    return res.status(400).send(`Webhook error: ${err.message}`);
  }

  const obj = event.data.object;

  switch (event.type) {

    case 'checkout.session.completed':
    case 'invoice.payment_succeeded': {
      const userId = obj.metadata?.userId ||
                     obj.subscription_details?.metadata?.userId;
      if (!userId) break;
      const cycle = obj.metadata?.cycle || 'monthly';
      const isTrialing = obj.status === 'trialing';

      await supabase.from('profiles').update({
        plan: 'pro',
        subscription_status: isTrialing ? 'trialing' : 'active',
        billing_cycle: cycle,
        stripe_customer_id: obj.customer,
        stripe_subscription_id: obj.subscription || obj.id,
        had_trial: true,
        trial_end: isTrialing
          ? new Date(obj.trial_end * 1000).toISOString() : null,
        canceled_at: null,
        pro_access_until: null,
      }).eq('id', userId);
      break;
    }

    case 'customer.subscription.trial_will_end': {
      // Fires 3 days before trial ends
      // TODO: trigger reminder email via Resend
      console.log('Trial ending soon for:', obj.metadata?.userId);
      break;
    }

    case 'customer.subscription.deleted': {
      const userId = obj.metadata?.userId;
      if (!userId) break;
      await supabase.from('profiles').update({
        plan: 'free',
        subscription_status: 'canceled',
        canceled_at: new Date().toISOString(),
        pro_access_until: new Date(obj.current_period_end * 1000).toISOString(),
      }).eq('stripe_subscription_id', obj.id);
      break;
    }

    case 'invoice.payment_failed': {
      await supabase.from('profiles')
        .update({ subscription_status: 'past_due' })
        .eq('stripe_subscription_id', obj.subscription);
      break;
    }

    case 'customer.subscription.updated': {
      const userId = obj.metadata?.userId;
      if (!userId) break;
      const cycle = obj.items.data[0]?.price?.recurring?.interval === 'year'
        ? 'annual' : 'monthly';
      await supabase.from('profiles').update({
        subscription_status: obj.status,
        billing_cycle: cycle,
        plan: ['active','trialing'].includes(obj.status) ? 'pro' : 'free',
      }).eq('stripe_subscription_id', obj.id);
      break;
    }
  }

  res.json({ received: true });
}