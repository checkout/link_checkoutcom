'use strict';

/* Server */
var server = require('server');

/* API Includes */
var OrderMgr = require('dw/order/OrderMgr');
var BasketMgr = require('dw/order/BasketMgr');
var Resource = require('dw/web/Resource');
var Transaction = require('dw/system/Transaction');
var Logger = require('dw/system/Logger');
var Locale = require('dw/util/Locale');

var cartHelper = require('*/cartridge/scripts/cart/cartHelpers');
var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');
var CartModel = require('*/cartridge/models/cart');
var URLUtils = require('dw/web/URLUtils');

/* Checkout.com Event functions */
var eventsHelper = require('*/cartridge/scripts/helpers/eventsHelper');
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');

/** Utility **/
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var paymentHelper = require('*/cartridge/scripts/helpers/paymentHelper');
var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');

/** Apm Filter Configuration file **/
var ckoApmFilterConfig = require('*/cartridge/config/ckoApmFilterConfig');

// Card Mada Bins
var ckoMadaConfig = require('*/cartridge/config/ckoMadaConfig');

/** Checkout Data Configuration File **/
var constants = require('*/cartridge/config/constants');

/**
 * Whether the payment is for the order's currency and amount: the order total,
 * or the Checkout.com payment instrument's amount (the rest paid by gift
 * certificate). A payment for less never places the order.
 * @param {dw.order.Order} order The order
 * @param {Object} payment The payment read back from Checkout.com
 * @returns {boolean} True when the amounts match
 */
function isPaidAmount(order, payment) {
    return orderGuard.isPaidAmount(order, payment);
}

/**
 * A payment without this site's marker (created before it was added, or by
 * another channel of the account) places an order that already recorded its
 * payment only when it is that payment: its reference alone is not enough.
 * @param {dw.order.Order} order The order
 * @param {Object} payment The payment read back from Checkout.com
 * @returns {boolean} True when the payment may place the order
 */
function isRecordedOrMarked(order, payment) {
    if (ckoHelper.isMarkedForSite(payment)) {
        return true;
    }

    var recorded = orderGuard.recordedPaymentIds(order);

    return recorded.length === 0 || recorded.indexOf(payment.id) !== -1;
}

/**
 * Whether a verified payment counts as a success for its order. Tamara and
 * Alipay settle as Captured or Pending (Authorized just before the capture); the other methods by their response
 * code, or by their type for vouchers and redirect methods.
 *
 * A bank payment (iDEAL, Bancontact, EPS, P24...) is usually still Pending when
 * the shopper is back: Checkout.com confirms it only by webhook. On the success
 * URL it places the order, which then waits for the webhook to be exported (or
 * cancelled). On the failure URL the shopper cancelled: it never does.
 * @param {dw.order.Order} order The order
 * @param {Object} payment The payment read back from Checkout.com
 * @param {boolean} [onSuccessUrl] Whether Checkout.com sent the shopper to the success URL
 * @returns {boolean} True when the order may be placed
 */
function isReturnSuccess(order, payment, onSuccessUrl) {
    if (!order || !payment || typeof payment !== 'object' || !payment.id || !isPaidAmount(order, payment)
        || !ckoHelper.isOwnSitePayment(payment) || !isRecordedOrMarked(order, payment)) {
        return false;
    }

    if (onSuccessUrl && payment.status === 'Pending' && order.getPaymentInstruments('CHECKOUTCOM_APM').length > 0) {
        return true;
    }

    var settlesAsCapturedOrPending = order.getPaymentInstruments(constants.CKO_TAMARA_PAYMENTINSTRUMENT).length > 0
        || order.getPaymentInstruments(constants.CKO_ALIPAYHK_PAYMENTINSTRUMENT).length > 0
        || order.getPaymentInstruments(constants.CKO_ALIPAYCN_PAYMENTINSTRUMENT).length > 0;

    return settlesAsCapturedOrPending
        ? (payment.status === 'Captured' || payment.status === 'Pending' || (payment.status === 'Authorized' && payment.approved !== false))
        : ckoHelper.redirectPaymentSuccess(payment);
}

/**
 * Read back the payment a gateway redirect is about, and load its order.
 *
 * Only a return URL this site issued for an order is looked up: it carries
 * the order number (ref) and a value only the storefront can compute (rt).
 * Anything else, including made-up or malformed payment ids, is answered
 * without calling Checkout.com, so anonymous requests cannot exhaust the
 * verification service. The lookup runs on a service of its own.
 *
 * With a cko-session-id the payment is fetched by id; without one it is found
 * by the order reference: the query string itself is never trusted, and the
 * payment must be for the order the URL was issued for.
 * @param {Object} querystring The redirect query string
 * @returns {Object} payment, order, unverified (Checkout.com could not be asked)
 */
function verifyRedirect(querystring) {
    var none = { payment: null, order: null, unverified: false };
    var signedRef = querystring.ref ? String(querystring.ref) : null;
    // A payment context created before its order (Tabby) returns with a value
    // of the shopper's own session instead
    var ref = ckoHelper.isReturnToken(signedRef, querystring.rt)
        ? signedRef
        : ckoHelper.getContextReturnOrder(querystring.ctx);

    if (!ref) {
        Logger.getLogger('checkoutcom').warn('Return request without a valid return token: not looked up.');

        return none;
    }

    var mode = ckoHelper.getValue(constants.CKO_MODE);
    var verifyService = 'cko.verify.returns.' + mode + '.service';
    var payment = null;
    var byReference = false;

    if (querystring['cko-session-id']) {
        if (!ckoHelper.isGatewayId(String(querystring['cko-session-id']))) {
            Logger.getLogger('checkoutcom').warn('Return for order {0} with a malformed cko-session-id: not looked up.', ref);

            return none;
        }

        payment = ckoHelper.gatewayClientRequest(verifyService, { paymentToken: querystring['cko-session-id'] });
    } else {
        if (querystring.reference && String(querystring.reference) !== ref) {
            return none;
        }

        var found = orderGuard.findPayments(ref, verifyService);

        if (!found.ok) {
            return { payment: null, order: null, unverified: true };
        }

        if (found.payments.length === 0) {
            return { payment: null, order: OrderMgr.getOrder(ref), unverified: false, byReference: true };
        }

        payment = ckoHelper.gatewayClientRequest(verifyService, { paymentToken: found.payments[0].id });
        byReference = true;
    }

    if (!payment || typeof payment !== 'object' || !payment.reference) {
        return { payment: null, order: null, unverified: true };
    }

    if (!ckoHelper.isOwnSitePayment(payment)) {
        // Another site's payment with an order number that also exists here
        Logger.getLogger('checkoutcom').warn('Return for payment {0} of another site: ignored.', payment.id);

        return none;
    }

    if (String(payment.reference) !== ref) {
        Logger.getLogger('checkoutcom').warn('Return for order {0} names payment {1} of order {2}: ignored.', ref, payment.id, payment.reference);

        return none;
    }

    // A reference alone is not the gateway's redirect for a payment: it may
    // place an order its payment pays, never fail one
    return { payment: payment, order: OrderMgr.getOrder(payment.reference), unverified: false, byReference: byReference };
}

/**
 * Whether the order is the current shopper's: its customer is the session's
 * customer (a guest keeps the same customer for the session). A redirect URL
 * is only a link, which anyone can send to anyone: who the order belongs to
 * decides whether it may be failed, its basket restored or its confirmation
 * page (and its token) shown.
 * @param {Object} req The request
 * @param {dw.order.Order} order The order
 * @returns {boolean} True for the shopper's own order
 */
function isShoppersOrder(req, order) {
    var customer = order ? order.getCustomer() : null;
    var current = req && req.currentCustomer ? req.currentCustomer.raw : null;

    return !!customer && !!current && customer.getID() === current.ID;
}

/**
 * Whether the order is an ACH order of the current shopper, still waiting for
 * its payment: paid with CHECKOUTCOM_ACH (gift certificates aside) and nothing
 * else. The Plaid routes act on nothing else, so an order number and token of
 * another payment method's order can neither fail it nor reverse its payment.
 * @param {Object} req The request
 * @param {dw.order.Order} order The order
 * @returns {boolean} True when the Plaid routes may act on the order
 */
function isShoppersAchOrder(req, order) {
    if (!order || !isShoppersOrder(req, order)) {
        return false;
    }

    var instruments = order.getPaymentInstruments().toArray();
    var ach = instruments.filter(function(instrument) { return instrument.getPaymentMethod() === 'CHECKOUTCOM_ACH'; });
    var others = instruments.filter(function(instrument) {
        return instrument.getPaymentMethod() !== 'CHECKOUTCOM_ACH' && instrument.getPaymentMethod() !== 'GIFT_CERTIFICATE';
    });

    return ach.length > 0 && others.length === 0;
}

/**
 * A payment that went through for an order that can no longer be placed.
 * Failed before it was placed: a late success must not keep the money. A
 * cancelled or replaced order was placed and then closed by the merchant:
 * what happens to its payment is the merchant's decision, so only a payment
 * it was never placed with is released. Placed orders are never touched.
 * @param {dw.order.Order} order The closed order
 * @param {Object} payment The payment read back from Checkout.com
 * @param {boolean} success Whether the payment counts as a success for the order
 */
function releaseClosedOrderPayment(order, payment, success) {
    var current = orderGuard.reload(order);

    if (!current || orderGuard.isPlaced(current) || orderGuard.isOpen(current)) {
        return;
    }

    var funding = payment && payment.id ? orderGuard.recordedPaymentIds(current).indexOf(payment.id) !== -1 : true;

    if (success && orderGuard.isLive(payment) && (orderGuard.isFailed(current) || !funding)) {
        orderGuard.reversePayment(payment, current.getOrderNo());
    }
}

/**
 * Settle the order behind a gateway redirect, whichever leg (success or
 * failure URL) it arrived on. Safe to run more than once and alongside the
 * webhooks: an order is placed once, only an open order is failed, a placed
 * order is never downgraded, and a payment that cannot be applied is released.
 *
 * Another shopper's order (a link opened elsewhere) is placed when its payment
 * went through, but never failed nor its basket restored, and its confirmation
 * page is not shown: the webhooks and the abandoned-order check settle it.
 * @param {Object} req The request
 * @param {Object} res The response
 * @param {Object} verified The result of verifyRedirect
 * @param {boolean} onSuccessUrl Whether the shopper arrived on the success URL
 */
function settleRedirect(req, res, verified, onSuccessUrl) {
    var order = verified.order;
    var payment = verified.payment;

    if (verified.unverified) {
        // Checkout.com could not be asked: never a decline, nothing is changed
        paymentHelper.getUnverifiedPageRedirect(res);

        return;
    }

    if (!order) {
        paymentHelper.getFailurePageRedirect(res);

        return;
    }

    // Without a cko-session-id it is not known to be the gateway's own redirect
    var success = isReturnSuccess(order, payment, onSuccessUrl && !verified.byReference);
    var owned = isShoppersOrder(req, order);
    var confirm = function(placedOrder) {
        if (owned) {
            paymentHelper.getConfirmationPageRedirect(res, placedOrder);
        } else {
            paymentHelper.getUnverifiedPageRedirect(res);
        }
    };

    if (orderGuard.isPlaced(order)) {
        // A refresh, a second tab or the other leg: the order is already placed
        confirm(order);

        return;
    }

    if (!orderGuard.isOpen(order)) {
        releaseClosedOrderPayment(order, payment, success);
        paymentHelper.getFailurePageRedirect(res);

        return;
    }

    if (!success) {
        // A live payment for another amount or currency is not the order's: release it
        if (payment && payment.id && orderGuard.isLive(payment) && !isPaidAmount(order, payment)) {
            orderGuard.reversePayment(payment, order.getOrderNo());
        }

        // Failed only on the gateway's redirect for this order (a cko-session-id
        // Checkout.com confirms): a link carrying just the order number, which
        // any site can make the shopper's browser open, changes nothing
        if (owned && !verified.byReference && orderGuard.failOrder(order)) {
            ckoHelper.checkAndRestoreBasket(order);
        }

        paymentHelper.getFailurePageRedirect(res);

        return;
    }

    // A pending payment (a bank payment, Tamara, Alipay+) has not paid yet: the order is not
    // exported until a webhook confirms it
    var placed = orderGuard.placeOrder(order, null, { awaitingPayment: payment.status === 'Pending', payment: payment });

    if (placed.error) {
        if (placed.closed) {
            // Failed or cancelled by another request meanwhile
            releaseClosedOrderPayment(placed.order, payment, success);
        } else if (owned && orderGuard.failAndRelease(placed.order, payment)) {
            // Still open and the shopper's own: failed here first, and only then
            // is the payment released and the basket given back. Another request
            // (a link opened elsewhere) changes nothing: a retry or the webhooks
            // settle the order, and no payment is reversed under an order that a
            // concurrent request may still place
            ckoHelper.checkAndRestoreBasket(placed.order);
        }

        paymentHelper.getFailurePageRedirect(res);

        return;
    }

    var placedOrder = placed.order;

    try {
        Transaction.wrap(function() {
            // PAID when captured; otherwise never downgrade a PAID a capture webhook already set
            if (payment.status === 'Captured') {
                placedOrder.setPaymentStatus(placedOrder.PAYMENT_STATUS_PAID);
            } else if (placedOrder.getPaymentStatus().getValue() !== placedOrder.PAYMENT_STATUS_PAID) {
                placedOrder.setPaymentStatus(placedOrder.PAYMENT_STATUS_NOTPAID);
            }

            placedOrder.setConfirmationStatus(orderGuard.confirmationStatusFor(placedOrder));
        });
    } catch (e) {
        // A webhook updated the order at the same time; it carries the payment status
        Logger.getLogger('checkoutcom').warn('Order {0}: payment status not updated after placement: {1}', placedOrder.getOrderNo(), e.message);
    }

    confirm(placedOrder);
}

/**
 * The gateway payment id recorded on the order's instrument of a method.
 * @param {dw.order.Order} order The order
 * @param {string} paymentMethodId The payment method
 * @returns {string|null} The payment id
 */
function recordedPaymentId(order, paymentMethodId) {
    var instruments = order.getPaymentInstruments(paymentMethodId).toArray();
    var paymentId = instruments.length > 0 ? instruments[0].paymentTransaction.transactionID : null;

    return paymentId && paymentId !== order.getOrderNo() ? paymentId : null;
}

/**
 * Settle an MB WAY, Bizum or ACH order from its polling mailbox record. The
 * record only says that a webhook arrived: the order is placed only when the
 * payment recorded on its instrument, read back from Checkout.com, pays it
 * (its reference, approved, its amount and currency). A record that does not
 * match is discarded and the shopper keeps waiting.
 * @param {Object} res The response
 * @param {dw.order.Order} order The polled order (its token already checked)
 * @param {Object} notification The mailbox record (webhookType)
 * @param {string} paymentMethodId The order's payment method
 * @param {Object} mailbox The method's mailbox helper
 */
function settlePolledOrder(res, order, notification, paymentMethodId, mailbox) {
    var orderNo = order.getOrderNo();
    var paymentId = recordedPaymentId(order, paymentMethodId);
    var payment = paymentId ? orderGuard.readPayment(paymentId) : null;

    if (!payment) {
        // Not known yet, or Checkout.com could not be asked: polled again
        res.json({ status: 'pending' });

        return;
    }

    if (!orderGuard.isPaymentFor(order, payment, { allowPending: true })) {
        Logger.getLogger('checkoutcom').warn('Order {0}: the polled notification ({1}) does not match its payment {2} ({3}); discarded.', orderNo, notification.webhookType, payment.id, payment.status);
        mailbox.deleteWebhookNotification(orderNo, paymentId);
        res.json({ status: 'pending' });

        return;
    }

    // Once only: a concurrent poll placing it first is a success. A payment
    // not captured yet is not exported until its capture webhook
    var paid = payment.status === 'Captured' || payment.status === 'Paid';
    var placeOrderResult = orderGuard.placeOrder(order, null, { awaitingPayment: !paid, payment: payment });

    if (placeOrderResult.error) {
        // Not placed, and not by anyone else: fail the order, and only then
        // release the payment; the record is done with, so a later poll does
        // not act on it again
        orderGuard.failAndRelease(order);
        mailbox.deleteWebhookNotification(orderNo, paymentId);
        res.json({ status: 'error' });

        return;
    }

    // Clean up the notification so subsequent polls don't re-place
    mailbox.deleteWebhookNotification(orderNo, paymentId);

    res.json({
        status: 'confirmed',
        confirmUrl: URLUtils.https(
            'Order-Confirm',
            'ID', order.orderNo,
            'token', order.orderToken
        ).toString(),
    });
}

/**
 * Handles responses from the Checkout.com payment gateway (the success URL of
 * 3DS and redirect payment methods).
 * @returns {string} The controller response
 */
server.get('HandleReturn', server.middleware.https, function(req, res, next) {
    settleRedirect(req, res, verifyRedirect(req.querystring || {}), true);

    return next();
});

/**
 * Handles a failed payment from the Checkout.com payment gateway (the failure
 * URL). The payment is verified like a return: the leg alone proves nothing.
 * @returns {string} The controller response
 */
server.get('HandleFail', server.middleware.https, function(req, res, next) {
    settleRedirect(req, res, verifyRedirect(req.querystring || {}), false);

    return next();
});

/**
 * Handles webhook responses from the Checkout.com payment gateway.
 * @returns {string} The controller response
 */
server.post('HandleWebhook', server.middleware.https, function(req, res, next) {
    var request = req;
    var hook = null;

    if (!ckoHelper.isValidResponse(request)) {
        // 401 so a misconfigured key shows as failed deliveries on the Dashboard
        res.setStatusCode(401);
        res.json({ response: Resource.msg('cko.webhook.failure', 'cko', null) });

        return next();
    }

    try {
        hook = JSON.parse(request.body);
    } catch (e) {
        hook = null;
    }

    if (hook && hook.data && !ckoHelper.isOwnSitePayment(hook.data)) {
        // An event of another site sharing the Checkout.com account (the same
        // order number may exist here): acknowledged, never applied. Events
        // without the marker (payments created before it) are applied as before
        Logger.getLogger('checkoutcom').info('Webhook {0} ({1}) is for a payment of site {2}: ignored.', hook.id, hook.type, hook.data.metadata.site_id);
        res.json({ response: Resource.msg('cko.webhook.success', 'cko', null) });

        return next();
    }

    if (hook && hook.id && orderGuard.isWebhookApplied(hook.id)) {
        // A repeated delivery: applying it again would duplicate transactions
        res.json({ response: Resource.msg('cko.webhook.success', 'cko', null) });

        return next();
    }

    // The order's funding payments before the event is applied: its handler
    // records the event's own payment id
    var fundingIds = hook && hook.data ? eventsHelper.getFundingPaymentIds(hook) : [];

    // Apply the event; once more when it lost a race with another update of
    // the order (ORMOptimisticLockingException), reading the order again
    var applyHook = function() {
        // Check the webhook event
        if (hook !== null && Object.prototype.hasOwnProperty.call(hook, 'type')) {
            // Get a camel case function name from event type
            var func = '';
            var parts = hook.type.split('_');
            for (var i = 0; i < parts.length; i++) {
                func += (i === 0) ? parts[i] : parts[i].charAt(0).toUpperCase() + parts[i].slice(1);
            }

            // Call the event
            if (typeof eventsHelper[func] === 'function') {
                eventsHelper[func](hook);
            }

            // An order placed with a pending payment: exported once paid, cancelled if not
            eventsHelper.settleAwaitingOrder(hook, fundingIds);

            // MB WAY: store capture/error webhook events in the webhookNotification custom object
            // so the client-side polling loop can detect them and act accordingly.
            var isMbway = hook.data && hook.data.metadata && hook.data.metadata.payment_processor === 'CHECKOUTCOM_MBWAY';
            if (isMbway) {
                var mbwayNotificationEvents = [
                    'payment_capture_pending',
                    'payment_captured',
                    'payment_declined',
                    'payment_expired',
                ];
                if (mbwayNotificationEvents.indexOf(hook.type) !== -1) {
                    var mbwayHelperInst = require('*/cartridge/scripts/helpers/mbwayHelper');
                    mbwayHelperInst.storeWebhookNotification(hook.data.reference, hook);
                }
            }

            // Bizum: store relevant webhook events in the webhookNotification custom object
            // so the client-side polling loop can detect them and act accordingly.
            var isBizum = hook.data && hook.data.metadata && hook.data.metadata.payment_processor === 'CHECKOUTCOM_BIZUM';
            if (isBizum) {
                var bizumNotificationEvents = [
                    'payment_pending',
                    'payment_capture_pending',
                    'payment_captured',
                    'payment_declined',
                    'payment_expired',
                ];
                if (bizumNotificationEvents.indexOf(hook.type) !== -1) {
                    var bizumHelperInst = require('*/cartridge/scripts/helpers/bizumHelper');
                    bizumHelperInst.storeWebhookNotification(hook.data.reference, hook);
                }
            }

            // ACH: store relevant webhook events in the webhookNotification custom object
            // so the client-side polling loop can detect them and act accordingly.
            // bank_account_updated is also stored so the processor token can be deleted.
            var isAch = hook.data && hook.data.metadata && hook.data.metadata.payment_processor === 'CHECKOUTCOM_ACH';
            if (isAch) {
                var achNotificationEvents = [
                    'payment_pending',
                    'payment_capture_pending',
                    'payment_captured',
                    'payment_declined',
                    'payment_expired',
                    'bank_account_updated',
                ];
                if (achNotificationEvents.indexOf(hook.type) !== -1) {
                    var achHelperInst = require('*/cartridge/scripts/helpers/achHelper');
                    achHelperInst.storeWebhookNotification(hook.data.reference, hook);
                }
            }
        }
    };

    try {
        for (var attempt = 1; attempt <= 2; attempt++) {
            try {
                applyHook();
                break;
            } catch (raceError) {
                if (attempt === 2 || !/OptimisticLocking/i.test(String(raceError && (raceError.javaName || raceError.name)) + ' ' + String(raceError && raceError.message))) {
                    throw raceError;
                }

                Logger.getLogger('checkoutcom').warn('Webhook {0} ({1}): the order was updated at the same time; applying it again.', hook && hook.id, hook && hook.type);
            }
        }
    } catch (e) {
        // Not recorded as applied: Checkout.com delivers it again (for example
        // after a write conflict with a shopper request on the same order)
        Logger.getLogger('checkoutcom').error('Webhook {0} ({1}) failed: {2}', hook && hook.id, hook && hook.type, e.message);
        res.setStatusCode(500);
        res.json({ response: Resource.msg('cko.webhook.failure', 'cko', null) });

        return next();
    }

    if (hook && hook.id) {
        orderGuard.markWebhookApplied(hook.id, hook.type);
    }

    // Set a success response
    res.json({
        response: Resource.msg(
            'cko.webhook.success',
            'cko',
            null
        ),
    });

    return next();
});

/**
 * Polls the webhookNotification custom object to determine MB WAY payment outcome.
 * On payment_capture_pending: places the order and returns the confirmation URL.
 * On payment_declined / payment_expired: returns the failure URL.
 * Otherwise: returns pending status so the client continues polling.
 * @returns {Object} JSON response with status and optional redirect URL
 */
server.get('CheckMBWayWebhook', server.middleware.https, function(req, res, next) {
    var orderNo = req.querystring.orderNo;
    var token = req.querystring.token;
    var order = OrderMgr.getOrder(orderNo);

    if (!order || order.orderToken !== token) {
        res.json({ status: 'error' });
        return next();
    }

    var mbwayHelperInst = require('*/cartridge/scripts/helpers/mbwayHelper');
    var notification = mbwayHelperInst.getWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_MBWAY'));

    if (!notification) {
        res.json({ status: 'pending' });
        return next();
    }

    var eventType = notification.webhookType;

    if (eventType === 'payment_capture_pending' || eventType === 'payment_captured') {
        settlePolledOrder(res, order, notification, 'CHECKOUTCOM_MBWAY', mbwayHelperInst);
    } else if (eventType === 'payment_declined' || eventType === 'payment_expired') {
        mbwayHelperInst.deleteWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_MBWAY'));

        res.json({
            status: 'failed',
            failureUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString(),
        });
    } else {
        res.json({ status: 'pending' });
    }

    return next();
});

/**
 * Polls the webhookNotification custom object to determine Bizum payment outcome.
 * On payment_capture_pending: places the order and returns the confirmation URL.
 * On payment_declined / payment_expired: returns the failure URL.
 * On payment_pending: returns pending status so the client continues polling.
 * Otherwise: returns pending status so the client continues polling.
 * @returns {Object} JSON response with status and optional redirect URL
 */
server.get('CheckBizumWebhook', server.middleware.https, function(req, res, next) {
    var orderNo = req.querystring.orderNo;
    var token = req.querystring.token;
    var order = OrderMgr.getOrder(orderNo);

    if (!order || order.orderToken !== token) {
        res.json({ status: 'error' });
        return next();
    }

    var bizumHelperInst = require('*/cartridge/scripts/helpers/bizumHelper');
    var notification = bizumHelperInst.getWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_BIZUM'));

    if (!notification) {
        res.json({ status: 'pending' });
        return next();
    }

    var eventType = notification.webhookType;

    if (eventType === 'payment_capture_pending' || eventType === 'payment_captured') {
        settlePolledOrder(res, order, notification, 'CHECKOUTCOM_BIZUM', bizumHelperInst);
    } else if (eventType === 'payment_declined' || eventType === 'payment_expired') {
        bizumHelperInst.deleteWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_BIZUM'));

        res.json({
            status: 'failed',
            failureUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString(),
        });
    } else {
        // payment_pending or any other event — keep polling
        res.json({ status: 'pending' });
    }

    return next();
});

/**
 * Gets the APM filter data.
 * @returns {string} The controller response
 */
server.get('GetApmFilter', server.middleware.https, function(req, res, next) {
    // Prepare some variables
    var basket = BasketMgr.getCurrentBasket();
    if (basket) {
        var currencyCode = basket.getCurrencyCode();
        // eslint-disable-next-line no-undef
        var currentLocale = request.getLocale();
        var locale = Locale.getLocale(currentLocale);
        var countryCode = locale.getCountry();

        // Prepare the filter object
        var filterObject = {
            country: countryCode,
            currency: currencyCode,
        };

        // Prepare the response object
        var responseObject = {
            filterObject: filterObject,
            ckoApmFilterConfig: ckoApmFilterConfig,
        };

        // Write the response
        res.json(responseObject);
    }

    return next();
});

server.post('GetShippingMethods', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var shippingHelper = require('*/cartridge/scripts/checkout/shippingHelpers');
    var CartModel = require('*/cartridge/models/cart');
    var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');
    var ShippingMgr = require('dw/order/ShippingMgr');

    var shipMethods = [];
    var shipCosts = {};
    var salesTax = {};
    var discounts = {};

    var currentBasket = BasketMgr.getCurrentBasket();

    // No basket (an expired session, or one not created yet): nothing to ship
    if (!currentBasket) {
        res.json({
            error: true,
            shipMethods: shipMethods,
            shipCosts: shipCosts,
            salesTax: salesTax,
            discounts: discounts,
            productDiscountTotal: 0,
        });

        return next();
    }

    var productDiscountTotal = 0;
    var productLineItems = currentBasket.getProductLineItems();
    for (var index = 0; index < productLineItems.length; index++) {
        var productLineItem = productLineItems[index];
        var priceAdjustments = productLineItem.getPriceAdjustments();
        for (var i = 0; i < priceAdjustments.length; i++) {
            var priceAdjustment = priceAdjustments[i];
            // eslint-disable-next-line operator-assignment
            productDiscountTotal = productDiscountTotal + priceAdjustment.priceValue;
        }
    }

    var shipment = currentBasket.defaultShipment;

    var defaultSelectedShippingMethod = ShippingMgr.getDefaultShippingMethod();
    var defaultSelectedShippingMethodId = defaultSelectedShippingMethod.ID;

    var address = req.form.address;

    if (address) {
        address = JSON.parse(req.form.address);
    }

    if (address) {
        var shipAddress = {
            firstName: address.firstName,
            lastName: address.lastName,
            address1: address.address1,
            address2: address.address2,
            city: address.city,
            stateCode: address.stateCode,
            postalCode: address.postalCode,
            countryCode: address.countryCode,
            phone: address.phone,
        };

        Transaction.wrap(function() {
            var shippingAddress = shipment.shippingAddress;

            if (!shippingAddress) {
                shippingAddress = shipment.createShippingAddress();
            }

            Object.keys(shipAddress).forEach(function(key) {
                var value = shipAddress[key];
                if (value) {
                    shippingAddress[key] = value;
                } else {
                    shippingAddress[key] = null;
                }
            });
        });
    }

    if (currentBasket.shipments && currentBasket.shipments[0]) {
        var applicableShippingMethods = shippingHelper.getApplicableShippingMethods(currentBasket.shipments[0], null, currentBasket);
        // eslint-disable-next-line guard-for-in, no-restricted-syntax
        for (var key in applicableShippingMethods) {
            var applicableShippingMethod = applicableShippingMethods[key];
            if (applicableShippingMethod.ID) {
                // eslint-disable-next-line no-loop-func
                Transaction.wrap(function() {
                    shippingHelper.selectShippingMethod(shipment, applicableShippingMethod.ID);
                    basketCalculationHelpers.calculateTotals(currentBasket);
                    var basket = BasketMgr.getCurrentBasket();
                    var ship = {
                        id: applicableShippingMethod.ID,
                        label: applicableShippingMethod.displayName,
                        description: applicableShippingMethod.description,
                    };
                    shipMethods.push(ship);
                    shipCosts[applicableShippingMethod.ID] = basket.shippingTotalPrice.value.toString();
                    salesTax[applicableShippingMethod.ID] = basket.totalTax.value.toString();

                    var cartModel = new CartModel(currentBasket);
                    var totalDiscount = cartModel.totals.shippingLevelDiscountTotal.value + cartModel.totals.orderLevelDiscountTotal.value;
                    discounts[applicableShippingMethod.ID] = totalDiscount.toString();
                });
            }
        }
    }

    res.json({
        shipMethods: shipMethods,
        shipCosts: shipCosts,
        salesTax: salesTax,
        discounts: discounts,
        productDiscountTotal: productDiscountTotal,
        defaultShippingMethod: defaultSelectedShippingMethodId,
    });

    return next();
});

server.get('MadaBin', function(req, res, next) {
    try {
        // eslint-disable-next-line no-undef
        var binType = req.querystring.type;
        var madaBins = {};

        // eslint-disable-next-line no-undef
        var currentLocale = request.getLocale();
        var locale = Locale.getLocale(currentLocale);
        var countryCode = locale.getCountry();

        if (ckoHelper.isMADAPaymentsEnabled() && countryCode === 'SA') {
            madaBins = ckoMadaConfig[binType] || {};
        }

        res.json({
            error: false,
            madaBins: madaBins
        });
        return next();
        
    } catch (e) {
        res.json({
            error: true,
            errorObj: e
        });
        return next();
    }
});

/**
 * Verifies Cartes Bancaires Bin
 * @return {Object} The response object
 */
server.post('VerifyCartesBancaireBin', csrfProtection.validateAjaxRequest, function(req, res, next) {
    var mode = ckoHelper.getValue(constants.CKO_MODE);
    var serviceName = 'cko.cartes.bancaires.' + mode + '.service';
    var cardBin = req.form.cardBin;
    try {
        var responseObj = ckoHelper.gatewayClientRequest(
            serviceName,
            {
                "source": {
                    "type": "bin",
                    "bin": cardBin
                },
                "format": "basic"
            }
        );
        if (responseObj) {
            res.json({
                error: false,
                res: responseObj
            });
            return next();
        }
        res.json({
            error: true
        });
        return next();
    } catch (error ) {
        res.json({
            error: true,
            errorObject: error
        });
        return next();
    }
    return next();
});

/**
 * Handles Basket Creation when the user clicks on Google pay and Paypal Express in PDP Page
 * @returns {string} The controller response
 */
server.post('CreateBasketForPDP', csrfProtection.validateAjaxRequest, function(req, res, next) {
    var existingBasket = BasketMgr.getCurrentBasket();
    var tempPliRecords = {};
    if (existingBasket) {
        Transaction.wrap(function() {
            var productLineItems = existingBasket.getAllProductLineItems().iterator();
            while (productLineItems.hasNext()) {
                var productLineItem = productLineItems.next();
                if (!productLineItem.optionProductLineItem) {
                    var options = '';
                    if (productLineItem.optionProductLineItems && productLineItem.optionProductLineItems.length > 0) {
                        var optionProductLineItemRecord = productLineItem.optionProductLineItems[0];
                        options = [{
                            optionId: optionProductLineItemRecord.optionID,
                            selectedValueId: optionProductLineItemRecord.optionValueID,
                        }];
                        options = JSON.stringify(options);
                    }
                    tempPliRecords[productLineItem.productID] = {
                        productID: productLineItem.productID,
                        quantityValue: productLineItem.quantityValue,
                        options: options,
                    };
                }
                existingBasket.removeProductLineItem(productLineItem);
            }
        });
        session.privacy.temporaryBasketPlis = JSON.stringify(tempPliRecords);
    }

    var currentBasket = BasketMgr.getCurrentOrNewBasket();

    var previousBonusDiscountLineItems = currentBasket.getBonusDiscountLineItems();
    var productId = req.form.pid;
    var childProducts = [];
    var options = req.form.options ? JSON.parse(req.form.options) : [];
    var quantity;
    var cartResult;

    if (productId !== 'null') {
        if (currentBasket) {
            Transaction.wrap(function() {
                // The quantity selected on the page; addProductToCart checks the stock
                var requestedQuantity = Number(req.form.quantity);
                quantity = requestedQuantity >= 1 && requestedQuantity % 1 === 0 ? requestedQuantity : 1;
                cartResult = cartHelper.addProductToCart(
                    currentBasket,
                    productId,
                    quantity,
                    childProducts,
                    options
                );
                if (!cartResult.error) {
                    cartHelper.ensureAllShipmentsHaveMethods(currentBasket);
                    basketCalculationHelpers.calculateTotals(currentBasket);
                }
            });
        }

        var cartModel = new CartModel(currentBasket);

        var urlObject = {
            url: URLUtils.url('Cart-ChooseBonusProducts').toString(),
            configureProductstUrl: URLUtils.url('Product-ShowBonusProducts').toString(),
            addToCartUrl: URLUtils.url('Cart-AddBonusProducts').toString(),
        };

        var newBonusDiscountLineItem = cartHelper.getNewBonusDiscountLineItem(
            currentBasket,
            previousBonusDiscountLineItems,
            urlObject,
            cartResult.uuid
        );
        if (newBonusDiscountLineItem) {
            var allLineItems = currentBasket.allProductLineItems;
            var collections = require('*/cartridge/scripts/util/collections');
            collections.forEach(allLineItems, function(pli) {
                if (pli.UUID === cartResult.uuid) {
                    Transaction.wrap(function() {
                        pli.custom.bonusProductLineItemUUID = 'bonus'; // eslint-disable-line no-param-reassign
                        pli.custom.preOrderUUID = pli.UUID; // eslint-disable-line no-param-reassign
                    });
                }
            });
        }

        cartHelper.getReportingUrlAddToCart(currentBasket, cartResult.error);
    }

    // Not added (out of stock): give the shopper their own basket back
    if (cartResult.error) {
        ckoHelper.restoreBasket();
    }

    res.json({
        success: !cartResult.error,
        error: cartResult.error,
        message: cartResult.message,
    });

    return next();
});

/**
 * A CSRF token for the shopper's own session. Product pages are cached and shared
 * between shoppers, so the token in their HTML can be another session's: sending it
 * fails the check, and SFRA then logs the shopper out. This response is not cached,
 * and other sites cannot read it.
 */
server.get('Token', server.middleware.https, csrfProtection.generateToken, function(req, res, next) {
    res.json({ token: res.getViewData().csrf.token });

    return next();
});

server.post('restoreTemporaryBasket', csrfProtection.validateAjaxRequest, function(req, res, next) {
    ckoHelper.restoreBasket();
});

/**
 * Polls the webhookNotification custom object to determine ACH payment outcome.
 * On payment_pending: returns pending status so the client continues to show the spinner.
 * On payment_capture_pending: places the order and returns the confirmation URL.
 * On payment_declined / payment_expired: returns the failure URL.
 * Otherwise: returns pending status so the client continues polling.
 * @returns {Object} JSON response with status and optional redirect URL
 */
server.get('CheckAchWebhook', server.middleware.https, function(req, res, next) {
    var orderNo = req.querystring.orderNo;
    var token = req.querystring.token;
    var order = OrderMgr.getOrder(orderNo);

    if (!order || order.orderToken !== token) {
        res.json({ status: 'error' });
        return next();
    }

    var achHelperInst = require('*/cartridge/scripts/helpers/achHelper');
    var notification = achHelperInst.getWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_ACH'));

    if (!notification) {
        res.json({ status: 'pending' });
        return next();
    }

    var eventType = notification.webhookType;

    if (eventType === 'payment_capture_pending' || eventType === 'payment_captured') {
        settlePolledOrder(res, order, notification, 'CHECKOUTCOM_ACH', achHelperInst);
    } else if (eventType === 'payment_declined') {
        // eventsHelper.paymentDeclined already called OrderMgr.failOrder — do NOT call it again
        achHelperInst.deleteWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_ACH'));

        res.json({
            status: 'failed',
            failureUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString(),
        });
    } else if (eventType === 'payment_expired') {
        // AC11: server does NOT fail the order for ACH payment_expired,
        // but the client must stop polling and allow the shopper to retry.
        achHelperInst.deleteWebhookNotification(orderNo, recordedPaymentId(order, 'CHECKOUTCOM_ACH'));

        res.json({
            status: 'failed',
            failureUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString(),
        });
    } else {
        // payment_pending, bank_account_updated, or any other event — keep polling
        res.json({ status: 'pending' });
    }

    return next();
});

/**
 * Calls the Plaid /link/token/create API to obtain a Link token for the client-side
 * Plaid Link popup. Reads Plaid credentials from SFCC site preferences.
 * @returns {Object} JSON response with linkToken or error flag
 */
server.post('GetPlaidLinkToken', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var Site = require('dw/system/Site');
    var plaidService = require('*/cartridge/scripts/services/plaid');

    var orderNo = req.form.orderNo;
    var token = req.form.token;
    var order = OrderMgr.getOrder(orderNo);

    var failureUrl = paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString();

    if (!order || order.orderToken !== token || !isShoppersAchOrder(req, order) || !orderGuard.isOpen(order)) {
        Logger.getLogger('checkoutcom').warn('GetPlaidLinkToken refused: not an open ACH order of this shopper.');
        res.json({ error: true, failureUrl: failureUrl });
        return next();
    }

    try {
        var plaidClientId = Site.getCurrent().getCustomPreferenceValue('ckoPlaidClientId');
        var plaidSecret = Site.getCurrent().getCustomPreferenceValue('ckoPlaidSecret');
        var plaidClientName = Site.getCurrent().getCustomPreferenceValue('ckoPlaidClientName');

        if (!plaidClientId || !plaidSecret || !plaidClientName) {
            ckoHelper.log('GetPlaidLinkToken', 'Plaid credentials not configured in Site Preferences.');
            orderGuard.failOrder(order);
            res.json({ error: true, failureUrl: failureUrl });
            return next();
        }

        var mode = ckoHelper.getValue('ckoMode');
        var service = (mode === 'live') ? plaidService.live() : plaidService.sandbox();

        var resp = service.call({
            endpoint: '/link/token/create',
            body: {
                client_id: plaidClientId,
                secret: plaidSecret,
                client_name: plaidClientName,
                user: { client_user_id: order.orderNo },
                products: ['auth'],
                country_codes: ['US'],
                language: 'en',
            },
        });

        if (resp.status === 'OK' && resp.object && resp.object.statusCode === 200) {
            var plaidResponse = JSON.parse(resp.object.text);
            res.json({ error: false, linkToken: plaidResponse.link_token });
        } else {
            ckoHelper.log('GetPlaidLinkToken error', resp.errorMessage || (resp.object && resp.object.text));
            orderGuard.failOrder(order);
            res.json({ error: true, failureUrl: failureUrl });
        }
    } catch (e) {
        ckoHelper.log('GetPlaidLinkToken exception', e.message);
        orderGuard.failOrder(order);
        res.json({ error: true, failureUrl: failureUrl });
    }

    return next();
});

/**
 * Completes the Plaid token exchange and submits the ACH payment to Checkout.com.
 * Steps:
 *   1. Exchange publicToken → accessToken via Plaid /item/public_token/exchange
 *   2. Create processor token via Plaid /processor/token/create
 *   3. Save processor token to the customer Profile (AC6b)
 *   4. Submit payment to Checkout.com using the processor token
 * @returns {Object} JSON response with error flag and pending status
 */
server.post('ProcessAchPayment', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var Site = require('dw/system/Site');
    var PaymentMgr = require('dw/order/PaymentMgr');
    var plaidService = require('*/cartridge/scripts/services/plaid');

    var orderNo = req.form.orderNo;
    var token = req.form.token;
    var publicToken = req.form.publicToken;
    var accountId = req.form.accountId;

    var order = OrderMgr.getOrder(orderNo);

    var failureUrl = paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.INVALID, true).toString();

    if (!order || order.orderToken !== token || !publicToken || !accountId) {
        res.json({ error: true, failureUrl: failureUrl });
        return next();
    }

    // Only an ACH order of this shopper: nothing is called, reversed or
    // changed for any other order
    if (!isShoppersAchOrder(req, order)) {
        Logger.getLogger('checkoutcom').warn('ProcessAchPayment refused for order {0}: not an ACH order of this shopper.', orderNo);
        res.json({ error: true, failureUrl: failureUrl });
        return next();
    }

    // Submitted once: a repeated request (double callback, refresh) must not
    // charge the account again
    var achInstruments = order.getPaymentInstruments('CHECKOUTCOM_ACH').toArray();
    var alreadySubmitted = achInstruments.length > 0 && !!achInstruments[0].paymentTransaction.transactionID;

    if (!orderGuard.isOpen(orderGuard.reload(order)) || alreadySubmitted) {
        res.json(orderGuard.isPlaced(orderGuard.reload(order)) || alreadySubmitted
            ? { error: false, pending: true }
            : { error: true, failureUrl: failureUrl });
        return next();
    }

    try {
        var plaidClientId = Site.getCurrent().getCustomPreferenceValue('ckoPlaidClientId');
        var plaidSecret = Site.getCurrent().getCustomPreferenceValue('ckoPlaidSecret');
        var mode = ckoHelper.getValue('ckoMode');

        // Step 1: Exchange public token for access token
        var exchangeService = (mode === 'live') ? plaidService.live() : plaidService.sandbox();
        var exchangeResp = exchangeService.call({
            endpoint: '/item/public_token/exchange',
            body: {
                client_id: plaidClientId,
                secret: plaidSecret,
                public_token: publicToken,
            },
        });

        if (exchangeResp.status !== 'OK' || !exchangeResp.object || exchangeResp.object.statusCode !== 200) {
            ckoHelper.log('ProcessAchPayment exchange error', exchangeResp.errorMessage || (exchangeResp.object && exchangeResp.object.text));
            orderGuard.failOrder(order);
            res.json({ error: true, failureUrl: failureUrl });
            return next();
        }

        var accessToken = JSON.parse(exchangeResp.object.text).access_token;

        // Step 2: Create processor token
        var processorService = (mode === 'live') ? plaidService.live() : plaidService.sandbox();
        var processorResp = processorService.call({
            endpoint: '/processor/token/create',
            body: {
                client_id: plaidClientId,
                secret: plaidSecret,
                access_token: accessToken,
                account_id: accountId,
                processor: 'checkout',
            },
        });

        if (processorResp.status !== 'OK' || !processorResp.object || processorResp.object.statusCode !== 200) {
            ckoHelper.log('ProcessAchPayment processor token error', processorResp.errorMessage || (processorResp.object && processorResp.object.text));
            orderGuard.failOrder(order);
            res.json({ error: true, failureUrl: failureUrl });
            return next();
        }

        var processorToken = JSON.parse(processorResp.object.text).processor_token;

        // Step 3: Save processor token to customer profile (AC6b)
        var achHelperInst = require('*/cartridge/scripts/helpers/achHelper');
        if (order.getCustomer() && order.getCustomer().isAuthenticated()) {
            achHelperInst.saveProcessorToken(order.getCustomer(), processorToken);
        }

        // Step 4: Submit payment to Checkout.com
        var achPaymentHelper = require('*/cartridge/scripts/helpers/achPaymentHelper');
        var paymentResult = achPaymentHelper.handleRequest('CHECKOUTCOM_ACH', orderNo, processorToken);

        if (paymentResult.error) {
            // A failure (or a timeout) may still have created the payment: the
            // order is failed first, and only then is it released
            orderGuard.failAndRelease(order);
            res.json({ error: true, failureUrl: failureUrl });
            return next();
        }

        // Record the transaction ID on the payment instrument; a write conflict
        // with a webhook is retried and never fails an order that was charged
        var paymentInstruments = order.getPaymentInstruments('CHECKOUTCOM_ACH').toArray();
        if (paymentInstruments.length > 0) {
            orderGuard.recordTransaction(
                orderNo,
                paymentInstruments[0],
                PaymentMgr.getPaymentMethod('CHECKOUTCOM_ACH').getPaymentProcessor(),
                paymentResult.transactionID
            );
        }

        res.json({ error: false, pending: true });
    } catch (e) {
        ckoHelper.log('ProcessAchPayment exception', e.message);
        orderGuard.failAndRelease(order);
        res.json({ error: true, failureUrl: failureUrl });
    }

    return next();
});

/**
 * Places an Apple Pay order (the redirect of the paymentAuthorized.placeOrder
 * hook): only the shopper's own order, with its token, and only once the
 * payment recorded on it, read back from Checkout.com, pays it. A flag of the
 * fraud hook, recorded before the payment, leaves the order not confirmed.
 * An order that cannot be placed is failed, and only then is its payment released.
 * @returns {string} The controller response
 */
server.get('ApplePayConfirm', server.middleware.https, function(req, res, next) {
    var order = OrderMgr.getOrder(req.querystring.ID);

    if (!order || !req.querystring.token || order.orderToken !== req.querystring.token || !isShoppersOrder(req, order)
        || order.getPaymentInstruments('CHECKOUTCOM_APPLE_PAY').toArray().length === 0) {
        paymentHelper.getFailurePageRedirect(res);

        return next();
    }

    if (orderGuard.isPlaced(order)) {
        paymentHelper.getConfirmationPageRedirect(res, order);

        return next();
    }

    if (!orderGuard.isOpen(order)) {
        paymentHelper.getFailurePageRedirect(res);

        return next();
    }

    var paymentId = recordedPaymentId(order, 'CHECKOUTCOM_APPLE_PAY');
    var payment = paymentId ? orderGuard.readPayment(paymentId) : null;

    if (!payment) {
        // Not known, or Checkout.com could not be asked: never a decline
        paymentHelper.getUnverifiedPageRedirect(res);

        return next();
    }

    if (!orderGuard.isPaymentFor(order, payment)) {
        Logger.getLogger('checkoutcom').warn('Apple Pay order {0}: payment {1} ({2}) does not pay it.', order.orderNo, payment.id, payment.status);

        if (orderGuard.failAndRelease(order, payment)) {
            ckoHelper.checkAndRestoreBasket(order);
        }

        paymentHelper.getFailurePageRedirect(res);

        return next();
    }

    var placed = orderGuard.placeOrder(order, null, { payment: payment });

    if (placed.error) {
        if (orderGuard.failAndRelease(placed.order, payment)) {
            ckoHelper.checkAndRestoreBasket(placed.order);
        }

        paymentHelper.getFailurePageRedirect(res);

        return next();
    }

    try {
        Transaction.wrap(function() {
            if (payment.status === 'Captured') {
                placed.order.setPaymentStatus(placed.order.PAYMENT_STATUS_PAID);
            }
        });
    } catch (e) {
        Logger.getLogger('checkoutcom').warn('Apple Pay order {0}: payment status not updated after placement: {1}', placed.order.orderNo, e.message);
    }

    if (!placed.alreadyPlaced && placed.order.getCustomerEmail()) {
        try {
            require('*/cartridge/scripts/checkout/checkoutHelpers').sendConfirmationEmail(placed.order, req.locale.id);
        } catch (e) {
            Logger.getLogger('checkoutcom').error('Apple Pay order {0}: confirmation email not sent: {1}', placed.order.orderNo, e.message);
        }
    }

    paymentHelper.getConfirmationPageRedirect(res, placed.order);

    return next();
});

/*
 * Module exports
 */
module.exports = server.exports();
