import { z } from 'zod';
import { env } from '../../config/env.js';
import { LIMITS } from '../../lib/rate-limit.js';
import { createModule, requiredText, text } from '../../lib/http.js';
import { CURRENCIES } from '../../lib/money.js';
import { isValidTimezone } from '../../lib/time.js';
import { BASE_UNITS, ROLES } from '../../models/constants.js';
import { Settings } from '../../models/index.js';
import { pushEnabled } from '../alerts/service.js';
import { audit, diff } from '../audit/service.js';
import { deleteImage, imageBody, storeImage } from '../products/images.js';
import { isFirstAccount } from '../users/first-account.js';
import { clearSettingsCache, getSettings } from './service.js';

const { router, route } = createModule('/settings');
const FIELDS = ['businessName', 'address', 'phone', 'email', 'defaultLanguage', 'timezone', 'defaultUnit', 'defaultMinStock', 'signupEnabled', 'financeEnabled', 'currencies', 'reportFooter', 'notifications'] as const;

route({ method: 'get', path: '/public', summary: 'Branding for the sign-in screen', auth: 'public', handler: async () => { const s = await getSettings(); return { businessName: s.businessName, logoKey: s.logoKey, defaultLanguage: s.defaultLanguage, signupEnabled: s.signupEnabled ?? true, firstAccount: await isFirstAccount() }; } });
route({ method: 'get', path: '/', summary: 'Application settings', auth: ROLES, handler: async () => ({ ...(await getSettings()), pushPublicKey: pushEnabled ? env.VAPID_PUBLIC_KEY : null }) });
route({
  method: 'patch', path: '/', summary: 'Update settings', auth: ['SUPERADMIN'],
  body: z.strictObject({
    businessName: requiredText(100), address: text(300), phone: text(60), email: z.union([z.literal(''), z.email().max(200)]), defaultLanguage: z.enum(['fr', 'en']), timezone: z.string().max(60).refine(isValidTimezone, 'INVALID_TIMEZONE'),
    defaultUnit: z.enum(BASE_UNITS), defaultMinStock: z.number().int().min(0).max(1_000_000), signupEnabled: z.boolean(), financeEnabled: z.boolean(), currencies: z.array(z.enum(CURRENCIES)).min(1).max(2).refine((a) => new Set(a).size === a.length), reportFooter: text(200),
    notifications: z.strictObject({ lowStock: z.boolean(), outOfStock: z.boolean(), push: z.boolean(), retentionDays: z.number().int().min(7).max(730) }),
  }).partial(),
  handler: async ({ body, user, requestId }) => {
    clearSettingsCache();
    const before = await getSettings();
    const after = await Settings.findOneAndUpdate({ _id: 'app' }, { $set: body }, { returnDocument: 'after', runValidators: true }).lean();
    clearSettingsCache();
    const d = diff(before, after ?? before, FIELDS);
    if (d.changed) await audit({ user, action: 'SETTINGS_UPDATED', resource: 'SETTINGS', before: d.before, after: d.after, requestId });
    return getSettings();
  },
});
route({
  method: 'put', path: '/logo', summary: 'Upload the business logo', auth: ['SUPERADMIN'], limit: LIMITS.HEAVY, rawBody: imageBody,
  handler: async ({ req, user, requestId }) => {
    const old = (await getSettings()).logoKey;
    const logoKey = await storeImage(req);
    await Settings.updateOne({ _id: 'app' }, { $set: { logoKey } });
    clearSettingsCache();
    await deleteImage(old);
    await audit({ user, action: 'SETTINGS_LOGO_CHANGED', resource: 'SETTINGS', requestId });
    return { logoKey };
  },
});
export default router;
