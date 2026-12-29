'use strict';

/* Server */
var server = require('server');

/* API Includes */
var BasketMgr = require('dw/order/BasketMgr');
var CSRFProtection = require('dw/web/CSRFProtection');
var Logger = require('dw/system/Logger');
var Resource = require('dw/web/Resource');
var URLUtils = require('dw/web/URLUtils');

/* Middleware */
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');

/* Utility */
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var paymentHelper = require('*/cartridge/scripts/helpers/paymentHelper');
var flowHelper = require('*/cartridge/scripts/helpers/flowHelper');
var flowPaymentHelper = require('*/cartridge/scripts/helpers/flowPaymentHelper');

/**
 * Checkout.com Flow controller.
 *
 * Renders the Checkout Web Components (Flow) payment page for an order created by
 * the standard SFRA place order route, and settles the order once the gateway
 * confirms the payment.
 *
 * Route overview:
 *   Show         - renders Flow for the order reserved in the shopper session
 *   Session      - same payment session as Show, as JSON, so the checkout page can
 *                  mount Flow inline in the place order step
 *   CardSession  - payment session of the card form in the payment step, from the basket
 *   SurchargeNotice - the commercial card surcharge for the basket, for that card form
 *   Submit       - pays the session from the server: for that card form, and with the
 *                  commercial card surcharge when it is enabled
 *   Complete     - AJAX settlement, called from the onPaymentCompleted callback
 *   HandleReturn - success_url, used by the payment methods that redirect offsite
 *   HandleFail   - failure_url, and the shopper facing "cancel" target
 */

/**
 * Read the payment id out of a gateway redirect.
 * Flow returns cko-payment-id for completed payments; the session id is accepted
 * as a fallback because some payment methods only append that.
 * @param {Object} querystring The request query string
 * @returns {string|null} The payment id, or null when none is present
 */
function getReturnedPaymentId(querystring) {
    var keys = ['cko-payment-id', 'cko-session-id', 'cko-payment-session-id'];
    var found = null;

    keys.forEach(function(key) {
        if (!found && querystring[key]) {
            found = String(querystring[key]);
        }
    });

    // A made-up or malformed id is never sent to Checkout.com
    return found && ckoHelper.isGatewayId(found) ? found : null;
}

/**
 * Whether a gateway redirect comes from a return URL this site issued for an
 * order (its signed ref): only then is the payment looked up.
 * @param {Object} querystring The request query string
 * @returns {string|null} The order number the URL was issued for, or null
 */
function getReturnOrderNo(querystring) {
    var ref = querystring.ref ? String(querystring.ref) : null;

    return ckoHelper.isReturnToken(ref, querystring.rt) ? ref : null;
}

/**
 * Whether an order is the requesting shopper's: the Flow order of this
 * session, or an order of the session's customer (a guest keeps the same
 * customer for the session). A return URL is only a link, which anyone can
 * send to anyone: only the order's own shopper may have it failed, its basket
 * restored, or see its confirmation page (and its token).
 * @param {Object} req The request
 * @param {dw.order.Order} order The order
 * @returns {boolean} True for the shopper's own order
 */
function isShoppersOrder(req, order) {
    if (!order) {
        return false;
    }

    // eslint-disable-next-line no-undef
    if (session.privacy.ckoFlowOrderNo && session.privacy.ckoFlowOrderNo === order.getOrderNo()) {
        return true;
    }

    var owner = order.getCustomer ? order.getCustomer() : null;
    var current = req && req.currentCustomer ? req.currentCustomer.raw : null;

    return !!owner && !!current && owner.getID() === current.ID;
}

/**
 * Build the JSON payload that sends the shopper back to the payment step after a
 * Flow payment could not be settled.
 * @param {Object} [result] The completeOrder result
 * @returns {Object} The error response payload
 */
function getPaymentErrorPayload(result) {
    var isSurcharge = !!result && result.surchargeMismatch === true;

    return {
        error: true,
        errorMessage: isSurcharge ? Resource.msg('cko.payment.surcharge', 'cko', null) : ckoHelper.getPaymentFailureMessage(),
        redirectUrl: paymentHelper.getPaymentErrorUrl(isSurcharge
            ? paymentHelper.PAYMENT_ERRORS.SURCHARGE
            : paymentHelper.PAYMENT_ERRORS.INVALID).toString(),
    };
}

/**
 * The payload for a payment that could not be confirmed (Checkout.com
 * unreachable): never a decline, the shopper must not pay again.
 * @returns {Object} The error response payload
 */
function getPaymentUnverifiedPayload() {
    var message = Resource.msg('cko.payment.unverified', 'cko', null);

    return {
        error: true,
        errorMessage: message,
        redirectUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.UNVERIFIED).toString(),
    };
}

/**
 * Finish a settled Flow order: the confirmation email (only for the request
 * that placed it) and the session clean-up.
 * @param {Object} req The request
 * @param {Object} result The completeOrder result
 */
function finishOrder(req, result) {
    if (!result.alreadyPlaced) {
        flowPaymentHelper.sendConfirmationEmail(result.order, req.locale.id);
    }

    flowPaymentHelper.clearSession();
    req.session.privacyCache.set('usingMultiShipping', false);
}

/**
 * Create the Flow payment session for an order reserved in the shopper session.
 * Shared by Show and Session so the page and the inline mount behave the same.
 * The order is failed, and the basket restored, when it cannot be paid for.
 * @param {string} orderNo The order number the shopper is paying for
 * @param {string} routeName The calling route, for the log message
 * @returns {Object|null} The order and payment session, or null on failure
 */
function startPaymentSession(orderNo, routeName) {
    var order = flowPaymentHelper.getSessionOrder(orderNo);

    if (!order) {
        Logger.getLogger('checkoutcom').warn(
            'Flow {0} requested for an order that is not valid for this session.',
            routeName
        );

        return null;
    }

    if (!flowHelper.isEnabled()) {
        flowPaymentHelper.failOrder(order);

        return null;
    }

    if (flowHelper.getSurchargePercentage() === 0) {
        // Switched off since an earlier attempt: this session is paid without it
        flowHelper.applySurcharge(order, 0);
    }

    var sessionResult = flowHelper.createPaymentSession(order);

    if (sessionResult.error) {
        flowPaymentHelper.failOrder(order);

        return null;
    }

    // eslint-disable-next-line no-undef
    session.privacy.ckoFlowSessionId = sessionResult.session.id;

    return { order: order, session: sessionResult.session, cancelToken: flowPaymentHelper.issueCancelToken(order.getOrderNo()) };
}

/**
 * The Flow view data, with a cancel link only this session can use.
 * @param {Object} started The startPaymentSession result
 * @returns {Object} The view data
 */
function getViewData(started) {
    var viewData = flowHelper.getViewData(started.order, started.session);

    viewData.failureUrl = URLUtils.https('CKOFlow-HandleFail', 'ref', started.order.getOrderNo(), 'ct', started.cancelToken).toString();

    return viewData;
}

/**
 * Release a payment that completed for a Flow order already given up, and
 * tell the shopper.
 * @param {Object} payment The payment read back from Checkout.com
 * @returns {boolean} True when the payment was released
 */
function releaseLatePayment(payment) {
    return flowPaymentHelper.releaseLatePayment(payment);
}

/**
 * Renders the Flow payment page for the order currently being paid for.
 */
server.get('Show', server.middleware.https, csrfProtection.generateToken, function(req, res, next) {
    var started = startPaymentSession(req.querystring.ref, 'Show');

    if (!started) {
        paymentHelper.getFailurePageRedirect(res);

        return next();
    }

    res.render('checkout/flow/flowPayment', {
        ckoFlow: getViewData(started),
    });

    return next();
});

/**
 * Returns the Flow payment session as JSON so the checkout page can mount Flow
 * inline in the place order step, instead of redirecting to Show. Called over
 * AJAX right after CheckoutServices-PlaceOrder has created the order.
 */
server.post('Session', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var started = startPaymentSession(req.querystring.ref, 'Session');

    if (!started) {
        res.json(getPaymentErrorPayload());

        return next();
    }

    var viewData = getViewData(started);

    // A fresh token for the CKOFlow-Complete call that settles the order
    viewData.csrfName = CSRFProtection.getTokenName();
    viewData.csrfToken = CSRFProtection.generateToken();
    viewData.title = Resource.msg('cko.flow.page.title', 'cko', null);
    viewData.cancelLabel = Resource.msg('cko.flow.cancel', 'cko', null);
    viewData.genericError = Resource.msg('cko.flow.error.generic', 'cko', null);
    viewData.loadError = Resource.msg('cko.flow.error.unavailable', 'cko', null);

    res.json({
        error: false,
        ckoFlow: viewData,
    });

    return next();
});

/**
 * Creates the payment session of the card form in the payment step, before
 * there is an order. The card is only charged by Submit, for the order.
 */
server.post('CardSession', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var basket = BasketMgr.getCurrentBasket();
    var created = basket && flowHelper.isCardDisplay()
        ? flowHelper.createCardSession(basket)
        : { error: true };

    if (created.error) {
        res.json({ error: true });

        return next();
    }

    // eslint-disable-next-line no-undef
    session.privacy.ckoFlowCardSessionId = created.session.id;

    var viewData = flowHelper.getCardViewData(created.session);

    viewData.csrfName = CSRFProtection.getTokenName();
    viewData.csrfToken = CSRFProtection.generateToken();
    viewData.genericError = Resource.msg('cko.flow.error.generic', 'cko', null);
    viewData.loadError = Resource.msg('cko.flow.error.unavailable', 'cko', null);
    viewData.incompleteError = Resource.msg('cko.flow.card.incomplete', 'cko', null);

    res.json({ error: false, ckoFlow: viewData });

    return next();
});

/**
 * The surcharge of a commercial card for the basket as it is now. Only shown:
 * the amount charged is calculated again when the payment is submitted.
 */
server.get('SurchargeNotice', server.middleware.https, function(req, res, next) {
    var basket = BasketMgr.getCurrentBasket();

    var isShown = basket && flowHelper.isCardDisplay();

    res.json({
        notice: isShown ? flowHelper.getSurchargeNotice(basket) : '',
        summary: isShown ? flowHelper.getSurchargeSummary(basket) : null,
    });

    return next();
});

/**
 * Pays the payment session from the server, for the order total including the
 * surcharge of a commercial card. Called from the Flow handleSubmit callback,
 * which needs the Checkout.com response unmodified.
 */
server.post('Submit', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var order = flowPaymentHelper.getSessionOrder(req.form.orderNo);
    var isCardForm = req.form.cardForm === 'true';
    // eslint-disable-next-line no-undef
    var sessionId = isCardForm ? session.privacy.ckoFlowCardSessionId : session.privacy.ckoFlowSessionId;

    if (!order) {
        res.json(getPaymentErrorPayload());

        return next();
    }

    if (!sessionId || !req.form.sessionData) {
        res.json({ error: true, errorMessage: Resource.msg('cko.flow.error.generic', 'cko', null) });

        return next();
    }

    var submitted;

    try {
        submitted = flowHelper.submitPaymentSession(order, sessionId, String(req.form.sessionData), req.form.cardCategory, isCardForm);
    } catch (e) {
        Logger.getLogger('checkoutcom').error('Flow Submit failed for order {0}: {1}', order.getOrderNo(), e.message);
        submitted = { error: true };
    }

    if (submitted.unverified) {
        // Kept open: checked again by the abandoned-order check and the webhooks
        res.json(getPaymentUnverifiedPayload());

        return next();
    }

    // On an error the order stays open, so the shopper can try again
    res.json(submitted.error
        ? { error: true, errorMessage: Resource.msg('cko.flow.error.generic', 'cko', null) }
        : { error: false, payment: submitted.payment });

    return next();
});

/**
 * Settles the order after the Flow component reports a completed payment.
 * Called over AJAX from the onPaymentCompleted callback.
 */
server.post('Complete', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var order = flowPaymentHelper.getSessionOrder(req.form.orderNo);
    var result;

    if (!ckoHelper.isGatewayId(String(req.form.paymentId || ''))) {
        // Never sent to Checkout.com; the order stays as it is
        res.json(getPaymentErrorPayload());

        return next();
    }

    if (order) {
        result = flowPaymentHelper.completeOrder(order, req.form.paymentId);
    } else {
        // eslint-disable-next-line no-undef
        var placed = req.form.orderNo === session.privacy.ckoFlowOrderNo
            ? flowPaymentHelper.getPlacedFlowOrder(req.form.orderNo)
            : null;

        // HandleReturn (or a refresh) placed it first: the same confirmation
        result = placed ? { error: false, alreadyPlaced: true, order: placed } : { error: true };

        // This session's order was given up while its payment went through:
        // the payment is released, the shopper is told so
        if (!placed && req.form.orderNo === session.privacy.ckoFlowOrderNo) { // eslint-disable-line no-undef
            var late = flowHelper.getPaymentDetails(req.form.paymentId);

            if (late && late.reference === req.form.orderNo && releaseLatePayment(late)) {
                flowPaymentHelper.clearSession();
                res.json({
                    error: true,
                    errorMessage: Resource.msg('cko.payment.released', 'cko', null),
                    redirectUrl: paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.RELEASED).toString(),
                });

                return next();
            }
        }
    }

    if (result.error) {
        if (result.unverified) {
            // Kept open: checked again by the abandoned-order check
            res.json(getPaymentUnverifiedPayload());

            return next();
        }

        flowPaymentHelper.clearSession();

        res.json(getPaymentErrorPayload(result));

        return next();
    }

    finishOrder(req, result);

    res.json({
        error: false,
        redirectUrl: URLUtils.url(
            'Order-Confirm',
            'ID',
            result.order.getOrderNo(),
            'token',
            result.order.getOrderToken()
        ).toString(),
    });

    return next();
});

/**
 * Handles the gateway success_url for the Flow payment methods that take the
 * shopper offsite, such as iDEAL, Klarna or Multibanco.
 */
server.get('HandleReturn', server.middleware.https, function(req, res, next) {
    // Only a return URL this site issued, with a well-formed payment id, is
    // looked up: anything else is answered without calling Checkout.com
    var returnOrderNo = getReturnOrderNo(req.querystring);
    var paymentId = returnOrderNo ? getReturnedPaymentId(req.querystring) : null;
    var resolved = paymentId
        ? flowPaymentHelper.resolveReturnOrder(paymentId, returnOrderNo)
        : { order: null, payment: null };
    var order = resolved.order;
    var owned = true;
    var result;

    if (order) {
        // Another shopper's order (a link opened elsewhere) can only be placed
        // by its own verified payment: never failed, nor its basket restored here
        owned = isShoppersOrder(req, order);
        result = flowPaymentHelper.completeOrder(order, paymentId, resolved.payment, { owned: owned });
    } else {
        // Placed first by Complete (or an earlier visit of this URL)
        var placed = resolved.payment ? flowPaymentHelper.getPlacedFlowOrder(resolved.payment.reference) : null;

        owned = !placed || isShoppersOrder(req, placed);
        result = placed ? flowPaymentHelper.settlePlacedOrder(placed, resolved.payment) : null;

        if (!result && releaseLatePayment(resolved.payment)) {
            // Completed after its order was given up: released, and the shopper told so
            flowPaymentHelper.clearSession();
            paymentHelper.getReleasedPageRedirect(res);

            return next();
        }
    }

    if (!owned) {
        // Placed (or kept open) for its own shopper, who gets the confirmation
        // email; this request is not shown the order, and keeps its own session
        if (result && !result.error && !result.alreadyPlaced) {
            flowPaymentHelper.sendConfirmationEmail(result.order, req.locale.id);
        }

        if (result && result.error && !result.unverified) {
            paymentHelper.getFailurePageRedirect(res);
        } else {
            paymentHelper.getUnverifiedPageRedirect(res);
        }

        return next();
    }

    if (!result) {
        Logger.getLogger('checkoutcom').warn(
            'Flow return received without a resolvable order or payment id.'
        );

        if (paymentId && !resolved.payment && !resolved.mismatch) {
            // The payment could not be read back: not a decline
            paymentHelper.getUnverifiedPageRedirect(res);
        } else {
            paymentHelper.getFailurePageRedirect(res);
        }

        return next();
    }

    if (result.error) {
        if (result.unverified) {
            paymentHelper.getUnverifiedPageRedirect(res);

            return next();
        }

        flowPaymentHelper.clearSession();

        if (result.surchargeMismatch) {
            res.redirect(paymentHelper.getPaymentErrorUrl(paymentHelper.PAYMENT_ERRORS.SURCHARGE));
        } else {
            paymentHelper.getFailurePageRedirect(res);
        }

        return next();
    }

    finishOrder(req, result);

    paymentHelper.getConfirmationPageRedirect(res, result.order);

    return next();
});

/**
 * Handles the gateway failure_url, and the shopper choosing to go back to
 * checkout from the Flow page. The order is failed and the basket restored so
 * the shopper can pick a different payment method.
 */
server.get('HandleFail', server.middleware.https, function(req, res, next) {
    // eslint-disable-next-line no-undef
    var orderNo = req.querystring.ref || session.privacy.ckoFlowOrderNo;
    var order = flowPaymentHelper.getSessionOrder(orderNo);

    // A GET that any site can make the shopper's browser send: it gives up the
    // order only with proof that it comes from the shopper's own cancel link
    // (its token) or from the gateway's redirect for this order (a payment id
    // that Checkout.com confirms was made for it)
    if (order && !flowPaymentHelper.isCancelToken(req.querystring.ct, order.getOrderNo())) {
        // Looked up only for a failure URL this site issued for the order
        var returnedId = getReturnOrderNo(req.querystring) === order.getOrderNo() ? getReturnedPaymentId(req.querystring) : null;
        var returned = returnedId ? flowHelper.getPaymentDetails(returnedId, { returnRoute: true }) : null;

        if (!returned || returned.reference !== order.getOrderNo()) {
            Logger.getLogger('checkoutcom').warn('Flow HandleFail for order {0} without a cancel token or a payment of the order: the order is kept.', order.getOrderNo());
            paymentHelper.getPaymentPageRedirect(res);

            return next();
        }
    }

    // The failure URL (or going back) proves nothing about the payment: a
    // payment that went through completes the order instead of failing it
    var released = order ? flowPaymentHelper.releaseOrder(order) : { status: 'failed' };

    if (released.status === 'complete') {
        finishOrder(req, { order: released.order, alreadyPlaced: released.alreadyPlaced });
        paymentHelper.getConfirmationPageRedirect(res, released.order);

        return next();
    }

    if (released.status === 'unverified') {
        paymentHelper.getUnverifiedPageRedirect(res);

        return next();
    }

    flowPaymentHelper.clearSession();
    paymentHelper.getFailurePageRedirect(res);

    return next();
});

module.exports = server.exports();
