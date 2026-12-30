// @ts-check
import { Router } from 'express';
import { requireWebAppSession } from '../middleware/operator-auth.mjs';
import { assertActiveLicense } from '../../domain/licensing/service.mjs';
import { mintWispTicket, getWispTicketKeyFingerprint } from '../../domain/proxy/ticket.mjs';

const router = Router();

/**
 * POST /api/v1/proxy/ticket
 * Mints a short-lived (60s) stateless HMAC-signed ticket allowing the HANDEL Web App
 * (session_type = 'WEB_APP' with CAP_WEB_ACCESS) to open/reconnect the isolated Wisp relay.
 * Portal 'WEB' sessions receive 403 WEB_APP_SESSION_REQUIRED.
 * Starter/unpaid accounts without CAP_WEB_ACCESS receive 403 BE_PERM_ENTITLEMENT_EXCEEDED / BE_PERM_LICENSE_EXPIRED.
 */
router.post('/ticket', requireWebAppSession, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    // @ts-ignore
    const sessionId = req.sessionId;
    // @ts-ignore
    const sessionType = req.sessionType;

    await assertActiveLicense(undefined, accountId, 'CAP_WEB_ACCESS');

    const minted = mintWispTicket({
      accountId,
      sessionId,
      sessionType,
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ...minted,
      ticketKeyFingerprint: getWispTicketKeyFingerprint(),
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
