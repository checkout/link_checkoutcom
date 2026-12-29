'use strict';

/* API Includes */
var Logger = require('dw/system/Logger');
var Order = require('dw/order/Order');
var OrderMgr = require('dw/order/OrderMgr');
var CustomObjectMgr = require('dw/object/CustomObjectMgr');
var Transaction = require('dw/system/Transaction');

/* Utility */
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var constants = require('*/cartridge/config/constants');

/** Custom object type recording the webhook events already applied. */
var WEBHOOK_EVENT_TYPE = 'ckoWebhookEvent';

/** Payment statuses that hold money: an order failed with one of these must release it. */
var LIVE_PAYMENT_STATUSES = ['Authorized', 'Captured', 'Card Verified', 'Paid', 'Pending', 'Partially Captured'];
// A payment that pays its order (a Card Verified payment holds no money for it)
var PAID_PAYMENT_STATUSES = ['Authorized', 'Captured', 'Paid', 'Partially Captured'];

var log = Logger.getLogger('checkoutcom');

/**
 * Order state transitions that are safe when several requests handle the same
 * order at once: a 3DS or redirect return, a refresh, a second tab, a polling
 * loop and webhooks.
 *
 * SFCC uses optimistic locking: a request that loaded an order before another
 * one changed it fails to commit. So every transition re-reads the order and,
 * when it fails, re-reads it again to find out what the other request did,
 * instead of assuming the worst (failing a paid order, reversing its payment).
 *
 * A failure of the shopper's request or a lost response never proves that no
 * money moved, so an order that is failed has its payments looked up by
 * reference (the order number) and released.
 */
var orderGuard = {
    /**
     * @param {dw.order.Order} order The order
     * @returns {dw.order.Order|null} The order as currently stored
     */
    reload: function(order) {
        return order ? (OrderMgr.getOrder(order.getOrderNo()) || order) : null;
    },

    /**
     * @param {dw.order.Order} order The order
     * @returns {boolean} True when the order has been placed
     */
    isPlaced: function(order) {
        if (!order) {
            return false;
        }

        var status = order.getStatus().getValue();

        return status === Order.ORDER_STATUS_NEW
            || status === Order.ORDER_STATUS_OPEN
            || status === Order.ORDER_STATUS_COMPLETED;
    },

    /**
     * @param {dw.order.Order} order The order
     * @returns {boolean} True when the order still waits for its payment
     */
    isOpen: function(order) {
        return !!order && order.getStatus().getValue() === Order.ORDER_STATUS_CREATED;
    },

    /**
     * @param {dw.order.Order} order The order
     * @returns {boolean} True when the order was given up before it was placed
     */
    isFailed: function(order) {
        return !!order && order.getStatus().getValue() === Order.ORDER_STATUS_FAILED;
    },

    /**
     * Whether the order was flagged for fraud review: by the fraud detection
     * hook when it was placed, or by a Checkout.com risk rule.
     * @param {dw.order.Order} order The order
     * @returns {boolean} True when the order waits for a fraud review
     */
    isFraudFlagged: function(order) {
        try {
            return !!order && !!order.custom && order.custom.ckoFraudFlagged === true;
        } catch (e) {
            return false;
        }
    },

    /**
     * Record that the order is flagged for fraud review, so every route that
     * places or confirms it later (a return, a poll, Flow, a webhook) leaves it
     * not confirmed. Call inside a transaction.
     * @param {dw.order.Order} order The order
     */
    setFraudFlagged: function(order) {
        try {
            // eslint-disable-next-line no-param-reassign
            order.custom.ckoFraudFlagged = true;
        } catch (e) {
            // The ckoFraudFlagged attribute is not imported yet
            log.warn('Order {0}: fraud flag not recorded (import the Order attribute ckoFraudFlagged): {1}', order.getOrderNo(), e.message);
        }

        order.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
    },

    /**
     * Whether Checkout.com's risk rules flagged a payment (its response, or the
     * payment read back): the order it pays waits for a review.
     * @param {Object} payment The payment
     * @returns {boolean} True when the payment is flagged
     */
    isRiskFlagged: function(payment) {
        return !!payment && typeof payment === 'object' && !!payment.risk && payment.risk.flagged === true;
    },

    /**
     * The confirmation status an order may be given automatically: a flagged
     * order stays not confirmed until the merchant confirms it.
     * @param {dw.order.Order} order The order
     * @param {Object} [fraudDetectionStatus] The fraud hook result of this request
     * @param {Object} [payment] The payment the order is placed with
     * @returns {number} The confirmation status
     */
    confirmationStatusFor: function(order, fraudDetectionStatus, payment) {
        var flagged = (fraudDetectionStatus && fraudDetectionStatus.status === 'flag') || this.isFraudFlagged(order) || this.isRiskFlagged(payment);

        return flagged ? Order.CONFIRMATION_STATUS_NOTCONFIRMED : Order.CONFIRMATION_STATUS_CONFIRMED;
    },

    /**
     * Run the merchant's fraud detection hook on an order before its payment is
     * authorized, so a rejected order never holds a payment that a concurrent
     * return could place it with. A fail fails the order (it is still open and
     * unpaid) and blocks the session; a flag is recorded on the order.
     * @param {Object} req The request
     * @param {dw.order.LineItemCtnr} lineItemCtnr The basket (or the order) given to the hook
     * @param {dw.order.Order} order The order
     * @returns {Object} The fraud hook result
     */
    screenOrder: function(req, lineItemCtnr, order) {
        var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
        var fraudDetectionStatus = hooksHelper('app.fraud.detection', 'fraudDetection', lineItemCtnr, require('*/cartridge/scripts/hooks/fraudDetection').fraudDetection);
        var self = this;

        if (fraudDetectionStatus.status === 'fail') {
            this.failOrder(order);
            req.session.privacyCache.set('fraudDetectionStatus', true);
        } else if (fraudDetectionStatus.status === 'flag') {
            Transaction.wrap(function() {
                self.setFraudFlagged(order);
            });
        }

        return fraudDetectionStatus;
    },

    /**
     * Whether a payment covers the commercial card surcharge of a Flow order:
     * the surcharge matches the card charged, and the amount paid includes it.
     * Checked on the order as it is when placed, for every route that places it.
     * @param {dw.order.Order} order The order, freshly read
     * @param {Object} [payment] The payment it is placed with
     * @returns {boolean} False when the order must not be placed with this payment
     */
    isSurchargePaid: function(order, payment) {
        var flowConfig = require('*/cartridge/config/ckoFlowConfig');

        if (!payment || order.getPaymentInstruments(flowConfig.PAYMENT_METHOD_ID).toArray().length === 0) {
            return true;
        }

        var flowHelper = require('*/cartridge/scripts/helpers/flowHelper');

        return flowHelper.isSurchargeCorrect(order, payment)
            && (flowHelper.getAppliedSurcharge(order) === 0 || this.isPaidAmount(order, payment));
    },

    /**
     * Place an order once. Never fails the order: the caller decides what a
     * failure means (it usually releases the payment and fails the order).
     * @param {dw.order.Order} order The order
     * @param {Object} [fraudDetectionStatus] The fraud hook result: 'flag' leaves the order not confirmed
     * @param {Object} [options] awaitingPayment: the payment is pending, so the order is not exported until it is paid;
     *     payment (or riskFlagged): the payment it is placed with, whose Checkout.com risk flag keeps it not confirmed
     * @returns {Object} error, alreadyPlaced (placed by another request), closed (failed or cancelled),
     *     surchargeMismatch (not placed: the payment does not cover the card surcharge due)
     */
    placeOrder: function(order, fraudDetectionStatus, options) {
        var current = this.reload(order);
        var lastError = null;
        // Flagged by a Checkout.com risk rule: recorded on the order as it is
        // placed, not only when the payment_approved webhook arrives
        var riskFlagged = !!options && (options.riskFlagged === true || this.isRiskFlagged(options.payment));

        // Twice at most: a webhook writing a note or an instrument on the open
        // order at the same moment (optimistic locking) is not a reason to give
        // up the order, it is placed again on a fresh copy
        for (var attempt = 1; attempt <= 2; attempt += 1) {
            if (this.isPlaced(current)) {
                if (attempt > 1) {
                    log.info('Order {0} was placed by a concurrent request.', current.getOrderNo());
                }

                return { error: false, alreadyPlaced: true, order: current };
            }

            if (!this.isOpen(current)) {
                if (lastError) {
                    log.error('Order {0} could not be placed: {1}', current.getOrderNo(), lastError.message);
                }

                return { error: true, closed: true, order: current };
            }

            if (!this.isSurchargePaid(current, options && options.payment)) {
                return {
                    error: true,
                    closed: false,
                    surchargeMismatch: true,
                    order: current,
                };
            }

            try {
                Transaction.begin();

                var status = OrderMgr.placeOrder(current);

                if (status.isError()) {
                    throw new Error(status.getMessage() || 'placeOrder failed');
                }

                // As the SFRA placeOrder: an order flagged by fraud detection (now,
                // when it was created, or by a Checkout.com risk rule) is not confirmed
                if (riskFlagged) {
                    this.setFraudFlagged(current);
                }

                current.setConfirmationStatus(this.confirmationStatusFor(current, fraudDetectionStatus));
                current.setExportStatus(options && options.awaitingPayment
                    ? Order.EXPORT_STATUS_NOTEXPORTED
                    : Order.EXPORT_STATUS_READY);
                Transaction.commit();

                if (options && options.awaitingPayment) {
                    this.exportIfPaid(current, options.payment);
                }

                return { error: false, alreadyPlaced: false, order: current };
            } catch (e) {
                Transaction.rollback();
                lastError = e;

                // A concurrent request (another return, a poll) may have placed it
                current = this.reload(current);
            }
        }

        if (this.isPlaced(current)) {
            log.info('Order {0} was placed by a concurrent request.', current.getOrderNo());

            return { error: false, alreadyPlaced: true, order: current };
        }

        log.error('Order {0} could not be placed: {1}', current.getOrderNo(), lastError ? lastError.message : 'unknown error');

        return { error: true, closed: !this.isOpen(current), order: current };
    },

    /**
     * Release an order just placed with a pending payment for export when it has
     * been paid meanwhile. The webhook confirming the payment may arrive before
     * the order is placed: it then finds nothing to release, and is not sent
     * again. Never fails: an order still unpaid waits for its webhook.
     * @param {dw.order.Order} order The placed order
     * @param {Object} [payment] The payment it was placed with; else the one recorded on it
     */
    exportIfPaid: function(order, payment) {
        var paymentId = payment && payment.id ? payment.id : this.recordedPaymentIds(order)[0];
        var latest = this.readPayment(paymentId);

        if (!this.isPaymentFor(order, latest)) {
            return;
        }

        var current = order;

        // Once more on a fresh copy when a webhook wrote the order meanwhile
        for (var attempt = 1; attempt <= 2; attempt += 1) {
            try {
                var target = current;

                Transaction.wrap(function() { // eslint-disable-line no-loop-func
                    target.setExportStatus(Order.EXPORT_STATUS_READY);
                });

                return;
            } catch (e) {
                log.warn('Order {0} is paid but could not be released for export (attempt {1}): {2}', order.getOrderNo(), attempt, e.message);
                current = this.reload(current);
            }
        }
    },

    /**
     * Fail an order that is still waiting for its payment, and reopen the basket.
     * An order placed in the meantime is left alone.
     * @param {dw.order.Order} order The order
     * @returns {boolean} True when the order was failed by this call
     */
    failOrder: function(order) {
        var current = this.reload(order);

        // Twice at most: a webhook note committed at the same moment leaves the
        // order open, and it is failed on a fresh copy; one placed meanwhile is not
        for (var attempt = 1; attempt <= 2; attempt += 1) {
            if (!this.isOpen(current)) {
                return false;
            }

            try {
                var target = current;

                Transaction.wrap(function() { // eslint-disable-line no-loop-func
                    target.setPaymentStatus(Order.PAYMENT_STATUS_NOTPAID);
                    target.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
                    OrderMgr.failOrder(target, true);
                });

                return true;
            } catch (e) {
                log.warn('Order {0} could not be failed (changed by a concurrent request): {1}', current.getOrderNo(), e.message);
                current = this.reload(current);
            }
        }

        return false;
    },

    /**
     * Give up an order that cannot be placed, and only then release its money.
     * The order is failed first, and its payment is voided or refunded only
     * once the order is re-read as failed (by this call or another request): a
     * failed order can never be placed again. An order placed, cancelled or
     * still open after the attempt keeps its payment as it is, so no
     * interleaving ends with a placed order whose payment was reversed here.
     * @param {dw.order.Order} order The order
     * @param {Object} [payment] The payment to release; else every live payment found by the order's reference
     * @returns {boolean} True when this call failed the order (the caller may give the basket back)
     */
    failAndRelease: function(order, payment) {
        if (!order) {
            return false;
        }

        var failedHere = this.failOrder(order);

        if (!this.isFailed(this.reload(order))) {
            log.warn('Order {0} was not failed (placed or changed by a concurrent request): its payments are left as they are.', order.getOrderNo());

            return false;
        }

        if (payment && payment.id) {
            if (this.isLive(payment)) {
                this.reversePayment(payment, order.getOrderNo());
            }
        } else {
            this.reverseStrayPayments(order.getOrderNo());
        }

        return failedHere;
    },

    /**
     * How far a webhook takes an MB WAY, Bizum or ACH payment, for the polling
     * mailbox (webhookNotification): webhooks can arrive out of order, and a
     * later but lower event (payment_pending, bank_account_updated) must not
     * hide a capture from the polling loop.
     * @param {string} eventType The webhook event type
     * @returns {number} The rank: higher wins
     */
    notificationRank: function(eventType) {
        var ranks = {
            payment_pending: 1,
            bank_account_updated: 1,
            payment_capture_pending: 2,
            payment_captured: 3,
            payment_declined: 3,
            payment_expired: 3,
        };

        return ranks[eventType] || 0;
    },

    /**
     * @param {string} eventId The webhook event id
     * @returns {boolean} True when the event was already applied
     */
    isWebhookApplied: function(eventId) {
        if (!eventId) {
            return false;
        }

        try {
            return CustomObjectMgr.getCustomObject(WEBHOOK_EVENT_TYPE, eventId) !== null;
        } catch (e) {
            // The ckoWebhookEvent type is not imported yet: webhooks still work, without de-duplication
            log.warn('Webhook de-duplication unavailable (import the ckoWebhookEvent custom object type): {0}', e.message);

            return false;
        }
    },

    /**
     * Record a webhook event as applied, so a repeated delivery is skipped.
     * @param {string} eventId The webhook event id
     * @param {string} eventType The webhook event type
     */
    markWebhookApplied: function(eventId, eventType) {
        if (!eventId) {
            return;
        }

        try {
            Transaction.wrap(function() {
                if (CustomObjectMgr.getCustomObject(WEBHOOK_EVENT_TYPE, eventId) === null) {
                    CustomObjectMgr.createCustomObject(WEBHOOK_EVENT_TYPE, eventId).custom.eventType = eventType;
                }
            });
        } catch (e) {
            // A concurrent delivery of the same event recorded it first, or the
            // ckoWebhookEvent type is not imported yet
            log.info('Webhook event {0} not recorded: {1}', eventId, e.message);
        }
    },

    /**
     * Record the gateway payment id on the payment instrument. A webhook for the
     * same order may commit in between (optimistic locking), so the write is
     * retried once on a fresh copy; a write that still fails is logged, never
     * turned into a payment failure: the payment itself went through.
     * @param {string} orderNo The order number
     * @param {dw.order.PaymentInstrument} paymentInstrument The payment instrument
     * @param {dw.order.PaymentProcessor} paymentProcessor The payment processor
     * @param {string} transactionID The gateway payment id
     */
    recordTransaction: function(orderNo, paymentInstrument, paymentProcessor, transactionID) {
        var write = function(instrument) {
            Transaction.wrap(function() {
                instrument.paymentTransaction.setTransactionID(transactionID);
                instrument.paymentTransaction.setPaymentProcessor(paymentProcessor);
                // eslint-disable-next-line no-param-reassign
                instrument.custom.ckoPaymentData = '';
            });
        };

        try {
            write(paymentInstrument);
        } catch (e) {
            var order = OrderMgr.getOrder(orderNo);
            var fresh = order ? order.getPaymentInstruments().toArray().filter(function(instrument) {
                return instrument.getUUID() === paymentInstrument.getUUID();
            })[0] : null;

            try {
                if (!fresh) {
                    throw e;
                }

                write(fresh);
            } catch (retryError) {
                log.error('Payment {0} could not be recorded on order {1}: {2}', transactionID, orderNo, retryError.message);
            }
        }
    },

    /**
     * Find the payments made for an order (GET /payments?reference=orderNo).
     * @param {string} orderNo The order number (the payments' reference)
     * @param {string} [serviceId] The verification service (the return routes use one of their own)
     * @returns {{ok: boolean, payments: Array}} ok is false when Checkout.com could not be asked
     */
    findPayments: function(orderNo, serviceId) {
        if (!orderNo) {
            return { ok: true, payments: [] };
        }

        try {
            var response = ckoHelper.gatewayClientRequest(
                serviceId || ('cko.verify.charges.' + ckoHelper.getValue(constants.CKO_MODE) + '.service'),
                { query: 'reference=' + encodeURIComponent(orderNo) + '&limit=10' },
                'GET'
            );

            if (!response || typeof response !== 'object' || !Object.prototype.hasOwnProperty.call(response, 'data')) {
                return { ok: false, payments: [] };
            }

            return {
                ok: true,
                // Another site's payment for the same order number is not this order's
                payments: (response.data || []).filter(function(payment) {
                    return payment && payment.reference === orderNo && ckoHelper.isOwnSitePayment(payment);
                }),
            };
        } catch (e) {
            log.error('Payments of order {0} could not be looked up: {1}', orderNo, e.message);

            return { ok: false, payments: [] };
        }
    },

    /**
     * The gateway payment ids recorded on an order's payment instruments (the
     * order number, a placeholder of some methods, is not a payment).
     * @param {dw.order.Order} order The order
     * @returns {Array<string>} The payment ids
     */
    recordedPaymentIds: function(order) {
        if (!order) {
            return [];
        }

        return order.getPaymentInstruments().toArray().map(function(instrument) {
            return instrument.getPaymentTransaction().getTransactionID();
        }).filter(function(transactionID) {
            return !!transactionID && transactionID !== order.getOrderNo();
        });
    },

    /**
     * Read a payment back from Checkout.com by its id.
     * @param {string} paymentId The payment id
     * @returns {Object|null} The payment, or null when it could not be read
     */
    readPayment: function(paymentId) {
        if (!paymentId) {
            return null;
        }

        try {
            var payment = ckoHelper.gatewayClientRequest(
                'cko.verify.charges.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
                { paymentToken: paymentId }
            );

            if (!payment || typeof payment !== 'object' || !payment.id) {
                return null;
            }

            if (!ckoHelper.isOwnSitePayment(payment)) {
                log.warn('Payment {0} was created by another site ({1}): ignored.', payment.id, payment.metadata.site_id);

                return null;
            }

            return payment;
        } catch (e) {
            log.error('Payment {0} could not be read back: {1}', paymentId, e.message);

            return null;
        }
    },

    /**
     * Whether the payment is for the order's currency and amount: the order total,
     * or the order total less its gift certificates (the rest paid by them). Only
     * values fixed when the order was created count, never an instrument amount a
     * gateway event may have written. A payment for less never places the order.
     * @param {dw.order.Order} order The order
     * @param {Object} payment The payment read back from Checkout.com
     * @returns {boolean} True when the amounts match
     */
    isPaidAmount: function(order, payment) {
        var currency = String(order.getCurrencyCode());

        if (!payment || String(payment.currency || '').toUpperCase() !== currency.toUpperCase()) {
            return false;
        }

        var total = Number(ckoHelper.getAmount(order));
        var amounts = [total];
        var instruments = order.getPaymentInstruments();
        var list = instruments && typeof instruments.toArray === 'function' ? instruments.toArray() : (instruments || []);
        var giftCertificates = 0;

        list.forEach(function(instrument) {
            var transaction = instrument.getPaymentTransaction ? instrument.getPaymentTransaction() : null;
            var amount = transaction ? transaction.getAmount() : null;

            if (instrument.getPaymentMethod() === 'GIFT_CERTIFICATE' && amount && amount.isAvailable()) {
                giftCertificates += Number(ckoHelper.getFormattedPrice(amount.getValue().toFixed(2), currency));
            }
        });

        if (giftCertificates > 0 && giftCertificates < total) {
            amounts.push(total - giftCertificates);
        }

        return amounts.indexOf(Number(payment.amount)) !== -1;
    },

    /**
     * Whether a payment read back from Checkout.com pays this order: made for it
     * (its reference), approved, in a paid status, and for its amount and
     * currency. A declined, voided, refunded or expired payment never does.
     * @param {dw.order.Order} order The order
     * @param {Object} payment The payment read back from Checkout.com
     * @param {Object} [options] allowPending: a Pending payment counts (the order then waits for it)
     * @returns {boolean} True when the payment pays the order
     */
    isPaymentFor: function(order, payment, options) {
        if (!order || !payment || typeof payment !== 'object' || !payment.id) {
            return false;
        }

        // A pending payment is not approved yet: that is not a decline
        var isPending = !!options && options.allowPending === true && payment.status === 'Pending';

        if (payment.approved === false && !isPending) {
            return false;
        }

        if (String(payment.reference || '') !== String(order.getOrderNo()) || !ckoHelper.isOwnSitePayment(payment)) {
            return false;
        }

        return (isPending || PAID_PAYMENT_STATUSES.indexOf(payment.status) !== -1) && this.isPaidAmount(order, payment);
    },

    /**
     * @param {Object} payment A Checkout.com payment
     * @returns {boolean} True when the payment holds or took money
     */
    isLive: function(payment) {
        return !!payment && LIVE_PAYMENT_STATUSES.indexOf(payment.status) !== -1;
    },

    /**
     * Void a payment, or refund it when captured. Best effort: a failure is logged.
     * @param {Object} payment The payment (id, status)
     * @param {string} orderNo The order number, as the action reference
     * @returns {boolean} True when Checkout.com accepted the reversal
     */
    reversePayment: function(payment, orderNo) {
        // Never another site's payment that happens to carry the same order number
        if (!ckoHelper.isOwnSitePayment(payment)) {
            log.warn('Payment {0} was created by another site: not reversed for order {1}.', payment.id, orderNo);

            return false;
        }

        var captured = payment.status === 'Captured' || payment.status === 'Paid' || payment.status === 'Partially Captured';
        var action = captured ? 'refund' : 'void';

        try {
            var response = ckoHelper.gatewayClientRequest(
                'cko.transaction.' + action + '.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
                { chargeId: payment.id, reference: orderNo }
            );
            var accepted = !!response && typeof response === 'object' && !!response.action_id;

            if (accepted) {
                log.warn('Payment {0} of order {1} reversed ({2}): the order was not placed.', payment.id, orderNo, action);
            } else {
                log.error('Payment {0} of order {1} could not be reversed ({2}): {3}', payment.id, orderNo, action, ckoHelper.redactServiceLog(response));
            }

            return accepted;
        } catch (e) {
            log.error('Payment {0} of order {1} could not be reversed ({2}): {3}', payment.id, orderNo, action, e.message);

            return false;
        }
    },

    /**
     * Release every payment that still holds money for an order that is not
     * placed: a charge whose response was lost (timeout), or a late success.
     * @param {string} orderNo The order number
     * @returns {boolean} False when the payments could not be checked
     */
    reverseStrayPayments: function(orderNo) {
        var order = orderNo ? OrderMgr.getOrder(orderNo) : null;

        // Only for an order that can no longer be placed: the payments of a
        // placed order (or one a concurrent request may still place) are its own
        if (order && (this.isPlaced(order) || this.isOpen(order))) {
            log.warn('Payments of order {0} not released: the order is {1}.', orderNo, this.isPlaced(order) ? 'placed' : 'still open');

            return false;
        }

        var found = this.findPayments(orderNo);
        var self = this;

        if (!found.ok) {
            log.error('Order {0} failed but its payments could not be checked: review them on the Checkout.com Dashboard.', orderNo);

            return false;
        }

        found.payments.filter(this.isLive).forEach(function(payment) {
            self.reversePayment(payment, orderNo);
        });

        return true;
    },
};

module.exports = orderGuard;
