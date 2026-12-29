'use strict';

/* API Includes */
var OrderMgr = require('dw/order/OrderMgr');
var Order = require('dw/order/Order');
var Transaction = require('dw/system/Transaction');
var PaymentTransaction = require('dw/order/PaymentTransaction');
var PaymentMgr = require('dw/order/PaymentMgr');

/* Checkout.com Helper functions */
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var savedCardHelper = require('*/cartridge/scripts/helpers/savedCardHelper');
var transactionHelper = require('*/cartridge/scripts/helpers/transactionHelper');
var constants = require('*/cartridge/config/constants');
var flowConfig = require('*/cartridge/config/ckoFlowConfig');

var CONSTANTS = {
    PAYMENT_STATUS_PAID: 'PAYMENT_STATUS_PAID',
    PAYMENT_STATUS_NOTPAID: 'PAYMENT_STATUS_NOTPAID',
    ORDER_STATUS_CANCELLED: 'ORDER_STATUS_CANCELLED',
    ORDER_STATUS_FAILED: 'ORDER_STATUS_FAILED',
};

/**
 * Sets the payment status of an order based on the amount paid
 * The total amount paid is calculated by checking each transaction and adding/subtracting
 * based on the type of the transaction.
 * @param {dw.order.Order} order - The order the customer placed
 */
function setPaymentStatus(order) {
    var paymentInstruments = order.getPaymentInstruments().toArray();
    var amountPaid = 0;
    var orderTotal = order.getTotalGrossPrice().getValue();

    for (var i = 0; i < paymentInstruments.length; i++) {
        var paymentTransaction = paymentInstruments[i].paymentTransaction;
        if (paymentTransaction.type.value === 'CAPTURE') {
            amountPaid += paymentTransaction.amount.value;
            if (amountPaid > orderTotal) {
                amountPaid = orderTotal;
            }
        } else if (paymentTransaction.type.value === 'CREDIT') {
            amountPaid -= paymentTransaction.amount.value;
        }
    }

    if (amountPaid === orderTotal) {
        order.setPaymentStatus(order.PAYMENT_STATUS_PAID);
    } else if (amountPaid >= 0.01) {
        order.setPaymentStatus(order.PAYMENT_STATUS_PARTPAID);
    } else {
        order.setPaymentStatus(order.PAYMENT_STATUS_NOTPAID);
    }
}

/**
 * The gateway payment ids recorded on an order (its funding payments). The
 * order number, written as a placeholder by some methods, is not a payment.
 * @param {dw.order.Order} order The order
 * @returns {Array<string>} The recorded payment ids
 */
function getRecordedPaymentIds(order) {
    if (!order) {
        return [];
    }

    return order.getPaymentInstruments().toArray().map(function(instrument) {
        return instrument.paymentTransaction.transactionID;
    }).filter(function(transactionID) {
        return !!transactionID && transactionID !== order.getOrderNo();
    });
}

/**
 * Whether a webhook is about the payment the order is currently paid (or being
 * paid) with. An order can see several payments: a declined first attempt
 * before a successful one, or a stray payment. Only an event about the order's
 * own payment may fail it.
 * @param {dw.order.Order} order The order
 * @param {Object} hook The gateway webhook data
 * @param {Array<string>} [recordedIds] The ids recorded before the event was applied
 * @returns {boolean} True when the event may change the order's state
 */
function isOrderPayment(order, hook, recordedIds) {
    var recorded = recordedIds || getRecordedPaymentIds(order);

    if (recorded.length > 0) {
        return recorded.indexOf(hook.data.id) !== -1;
    }

    // Nothing recorded yet. Flow records its payment only on completion and the
    // shopper may retry within the same order, so its completion decides; the
    // other methods record the payment when it is submitted.
    return order.getPaymentInstruments(flowConfig.PAYMENT_METHOD_ID).size() === 0;
}

/**
 * Gateway event functions for the Checkout.com cartridge integration.
 */
var eventsHelper = {
    /**
     * Adds the gateway webhook information to the newly created order.
     * @param {Object} hook The gateway webhook data
     * @param {string} paymentStatus The payment status
     * @param {string} orderStatus The order status
     * @param {boolean} onlyIfNotPaid When true, skips status/order updates if GET() already set the order to PAID
     */
    addWebhookInfo: function(hook, paymentStatus, orderStatus, onlyIfNotPaid) {
        // Build details string outside the transaction (no DB writes here)
        var details = '';
        details += ckoHelper._('cko.webhook.event', 'cko') + ': ' + hook.type + '\n';
        details += ckoHelper._('cko.action.id', 'cko') + ': ' + hook.data.action_id + '\n';
        details += ckoHelper._('cko.transaction.paymentId', 'cko') + ': ' + hook.data.id + '\n';
        details += ckoHelper._('cko.transaction.eventId', 'cko') + ': ' + hook.id + '\n';
        details += ckoHelper._('cko.response.code', 'cko') + ': ' + hook.data.response_code + '\n';

        var flagDetails = (hook.data.risk && hook.data.risk.flagged)
            ? 'Subject: Payment authorized but flagged\nText: ' + hook.data.response_summary
            : null;

        // Load the order INSIDE the transaction so we always read the latest OCA version.
        // Loading it outside and then writing inside causes ORMOptimisticLockingException
        // when two webhooks for the same order arrive concurrently.
        Transaction.wrap(function() {
            var order = OrderMgr.getOrder(hook.data.reference);
            if (!order) { return; }

            order.addNote(ckoHelper._('cko.webhook.info', 'cko'), details);

            // If onlyIfNotPaid, skip status/order updates if GET() already confirmed the payment as PAID
            var alreadyPaid = onlyIfNotPaid && order.paymentStatus === Order.PAYMENT_STATUS_PAID;

            if (paymentStatus && !alreadyPaid) {
                order.setPaymentStatus(order[paymentStatus]);
            }

            if (flagDetails) {
                order.addNote(ckoHelper._('cko.webhook.info', 'cko'), flagDetails);
                // Recorded on the order: a placement or capture later keeps it not confirmed
                require('*/cartridge/scripts/helpers/orderGuard').setFraudFlagged(order);
            }

            // Only an event about the order's own payment fails it, and only while it waits for payment
            if (orderStatus && !alreadyPaid && (orderStatus.indexOf('CANCELLED') !== -1 || orderStatus.indexOf('FAILED') !== -1)
                && order.getStatus().getValue() === Order.ORDER_STATUS_CREATED && isOrderPayment(order, hook)) {
                OrderMgr.failOrder(order, true);
            }
        });
    },

    /**
     * Payment captured event.
     * @param {Object} hook The gateway webhook data
     */
    paymentCaptured: function(hook) {
        // Tamara is submitted with capture: true and placed on a single payment instrument
        // (no separate auth-instrument + capture-instrument pair like other processors), so
        // this branch flips that one instrument to CAPTURE in place instead of creating a new
        // instrument via createPaymentInstrument()/setPaymentStatus() further down.
        var isTamara = hook.data && hook.data.metadata && hook.data.metadata.payment_processor === 'CHECKOUTCOM_TAMARA';
        if (isTamara) {
            this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_PAID, null, true);
            var tamaraOrder = OrderMgr.getOrder(hook.data.reference);
            if (tamaraOrder) {
                var tamaraInstruments = tamaraOrder.getPaymentInstruments(constants.CKO_TAMARA_PAYMENTINSTRUMENT).toArray();
                if (tamaraInstruments.length > 0) {
                    Transaction.wrap(function() {
                        tamaraInstruments[0].paymentTransaction.setType(PaymentTransaction.TYPE_CAPTURE);
                        tamaraInstruments[0].paymentTransaction.custom.ckoActionId = hook.data.action_id;
                        tamaraInstruments[0].paymentTransaction.custom.ckoTransactionOpened = true;
                        tamaraInstruments[0].paymentTransaction.custom.ckoTransactionType = 'Capture';
                    });
                }
            }
            return;
        }

        // Alipay+ (AlipayHK/AlipayCN): this is a backup to the synchronous Get() call made in
        // CKOMain-HandleReturn (AC5/AC8) — only update the existing instrument if the Get() call
        // hasn't already paid the order. Both settle as a single Sale instrument (no separate
        // auth/capture pair), and their processor id doubles as the payment instrument type
        // (see constants.CKO_ALIPAYHK_PAYMENTINSTRUMENT / CKO_ALIPAYCN_PAYMENTINSTRUMENT).
        var alipayPlusProcessorIds = [constants.CKO_ALIPAYHK_PAYMENTINSTRUMENT, constants.CKO_ALIPAYCN_PAYMENTINSTRUMENT];
        var hookProcessorId = hook.data && hook.data.metadata && hook.data.metadata.payment_processor;
        var isAlipayPlus = alipayPlusProcessorIds.indexOf(hookProcessorId) !== -1;
        if (isAlipayPlus) {
            var alipayOrder = OrderMgr.getOrder(hook.data.reference);
            var alreadyPaid = alipayOrder && alipayOrder.paymentStatus === Order.PAYMENT_STATUS_PAID;

            this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_PAID, null, true);

            if (alipayOrder && !alreadyPaid) {
                var alipayInstruments = alipayOrder.getPaymentInstruments(hookProcessorId).toArray();
                if (alipayInstruments.length > 0) {
                    Transaction.wrap(function() {
                        alipayInstruments[0].paymentTransaction.setType(PaymentTransaction.TYPE_CAPTURE);
                        alipayInstruments[0].paymentTransaction.custom.ckoActionId = hook.data.action_id;
                        alipayInstruments[0].paymentTransaction.custom.ckoTransactionOpened = true;
                        alipayInstruments[0].paymentTransaction.custom.ckoTransactionType = 'Capture';
                        alipayOrder.setConfirmationStatus(require('*/cartridge/scripts/helpers/orderGuard').confirmationStatusFor(alipayOrder));
                    });
                }
            }
            return;
        }

        // Get the  transaction amount
        var transactionAmount = transactionHelper.getHookTransactionAmount(hook);

        // Create the webhook info
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_PAID, null);

        // Load the order
        var order = OrderMgr.getOrder(hook.data.reference);

        // Get the payment processor id — fall back to order's payment instrument for methods without metadata (e.g. Alma)
        var paymentProcessorId = (hook.data.metadata && hook.data.metadata.payment_processor)
            ? hook.data.metadata.payment_processor
            : order.getPaymentInstruments().toArray()[0].getPaymentMethod();

        // Create the captured transaction
        Transaction.wrap(function() {
            // Create the transaction
            var paymentInstrument = order.createPaymentInstrument(paymentProcessorId, transactionAmount);
            var paymentMethod = paymentInstrument.paymentMethod === 'CHECKOUTCOM_CARD' ? 'CREDIT_CARD' : paymentInstrument.paymentMethod;
            var paymentProcessor = PaymentMgr.getPaymentMethod(paymentMethod).getPaymentProcessor();
            paymentInstrument.paymentTransaction.transactionID = hook.data.id;
            paymentInstrument.paymentTransaction.paymentProcessor = paymentProcessor;
            paymentInstrument.paymentTransaction.custom.ckoActionId = hook.data.action_id;
            paymentInstrument.paymentTransaction.custom.ckoTransactionOpened = true;
            paymentInstrument.paymentTransaction.custom.ckoTransactionType = 'Capture';
            paymentInstrument.paymentTransaction.setType(PaymentTransaction.TYPE_CAPTURE);

            setPaymentStatus(order);

            // A capture never confirms an order flagged for fraud review
            order.setConfirmationStatus(require('*/cartridge/scripts/helpers/orderGuard').confirmationStatusFor(order));

            // Update the parent transaction state
            var parentTransaction = transactionHelper.getParentTransaction(hook, 'Authorization');
            if (parentTransaction) {
                parentTransaction.custom.ckoTransactionOpened = false;
                paymentInstrument.paymentTransaction.custom.ckoParentTransactionId = parentTransaction.transactionID;
            }
        });
    },

    /**
     * Payment authorized event.
     * @param {Object} hook The gateway webhook data
     */
    paymentApproved: function(hook) {
        // Create the webhook info. Webhooks can arrive out of order: an approval
        // delivered after the capture must not set a PAID order back to NOTPAID
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, null, true);

        // Create the authorized transaction
        transactionHelper.createAuthorization(hook);

        // Save the card if needed
        savedCardHelper.updateSavedCard(hook);
    },

    /**
     * Card verified event.
     * @param {Object} hook The gateway webhook data
     */
    cardVerified: function(hook) {
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, null);
    },

    /**
     * Authorization failed event.
     * @param {Object} hook The gateway webhook data
     */
    paymentDeclined: function(hook) {
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, CONSTANTS.ORDER_STATUS_FAILED, true);

        var declinedOrder = OrderMgr.getOrder(hook.data.reference);
        if (declinedOrder && declinedOrder.paymentStatus !== Order.PAYMENT_STATUS_PAID) {
            var declinedOrderRef = declinedOrder;
            Transaction.wrap(function() {
                declinedOrderRef.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
            });
        }

        // Delete the card if needed
        savedCardHelper.updateSavedCard(hook);
    },

    /**
     * Capture failed event.
     * @param {Object} hook The gateway webhook data
     */
    paymentCaptureDeclined: function(hook) {
        // A declined (partial) capture never undoes a capture that succeeded
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, CONSTANTS.ORDER_STATUS_FAILED, true);
    },

    /**
     * Payment refunded event.
     * @param {Object} hook The gateway webhook data
     */
    paymentRefunded: function(hook) {
        // Get the  transaction amount
        var transactionAmount = transactionHelper.getHookTransactionAmount(hook);

        // Create the webhook info
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_PAID, CONSTANTS.ORDER_STATUS_CANCELLED);

        // Load the order
        var order = OrderMgr.getOrder(hook.data.reference);

        // Get the payment processor id
        var paymentProcessorId = order.getPaymentInstruments().toArray()[0].getPaymentMethod();

        // Create the refunded transaction
        Transaction.wrap(function() {
            var paymentInstrument = order.createPaymentInstrument(paymentProcessorId, transactionAmount);
            var paymentMethod = paymentInstrument.paymentMethod === 'CHECKOUTCOM_CARD' ? 'CREDIT_CARD' : paymentInstrument.paymentMethod;
            var paymentProcessor = PaymentMgr.getPaymentMethod(paymentMethod).getPaymentProcessor();
            paymentInstrument.paymentTransaction.transactionID = hook.data.id;
            paymentInstrument.paymentTransaction.paymentProcessor = paymentProcessor;
            paymentInstrument.paymentTransaction.custom.ckoActionId = hook.data.action_id;
            paymentInstrument.paymentTransaction.custom.ckoTransactionOpened = false;
            paymentInstrument.paymentTransaction.custom.ckoTransactionType = 'Refund';
            paymentInstrument.paymentTransaction.setType(PaymentTransaction.TYPE_CREDIT);

            setPaymentStatus(order);

            // Update the parent transaction state
            var parentTransaction = transactionHelper.getParentTransaction(hook, 'Capture');
            if (parentTransaction) {
                parentTransaction.custom.ckoTransactionOpened = !transactionHelper.shouldCloseRefund(order);
                paymentInstrument.paymentTransaction.custom.ckoParentTransactionId = parentTransaction.transactionID;
            }
        });
    },

    /**
     * Payment voided event.
     * @param {Object} hook The gateway webhook data
     */
    paymentVoided: function(hook) {
        // Get the  transaction amount
        var transactionAmount = transactionHelper.getHookTransactionAmount(hook);

        // Create the webhook info
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, CONSTANTS.ORDER_STATUS_CANCELLED);

        // Load the order
        var order = OrderMgr.getOrder(hook.data.reference);

        // Get the payment processor id
        var paymentProcessorId = order.getPaymentInstruments().toArray()[0].getPaymentMethod();

        // Create the voided transaction
        Transaction.wrap(function() {
            // Create the transaction
            var paymentInstrument = order.createPaymentInstrument(paymentProcessorId, transactionAmount);
            var paymentMethod = paymentInstrument.paymentMethod === 'CHECKOUTCOM_CARD' ? 'CREDIT_CARD' : paymentInstrument.paymentMethod;
            var paymentProcessor = PaymentMgr.getPaymentMethod(paymentMethod).getPaymentProcessor();
            paymentInstrument.paymentTransaction.transactionID = hook.data.id;
            paymentInstrument.paymentTransaction.paymentProcessor = paymentProcessor;
            paymentInstrument.paymentTransaction.custom.ckoActionId = hook.data.action_id;
            paymentInstrument.paymentTransaction.custom.ckoTransactionOpened = false;
            paymentInstrument.paymentTransaction.custom.ckoTransactionType = 'Void';
            paymentInstrument.paymentTransaction.setType(PaymentTransaction.TYPE_AUTH_REVERSAL);

            setPaymentStatus(order);

            // Update the parent transaction state
            var parentTransaction = transactionHelper.getParentTransaction(hook, 'Authorization');
            if (parentTransaction) {
                parentTransaction.custom.ckoTransactionOpened = false;
                paymentInstrument.paymentTransaction.custom.ckoParentTransactionId = parentTransaction.transactionID;
            }
        });
    },

    /**
     * Void Payment
     * @param {Object} hook The gateway webhook data
     */
    paymentCanceled: function(hook) {
        // Utilize payment void method
        this.paymentVoided(hook);
    },

    /**
     * Payment pending event.
     * @param {Object} hook The gateway webhook data
     */
    paymentPending: function(hook) {
        this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, '', true);
    },

    /**
     * Payment expired event.
     * For ACH (AC11): retain Not Paid status, do NOT fail the order — no storefront action.
     * For all other methods: mark the order as failed.
     * @param {Object} hook The gateway webhook data
     */
    paymentExpired: function(hook) {
        var isAch = hook.data && hook.data.metadata &&
                    hook.data.metadata.payment_processor === 'CHECKOUTCOM_ACH';

        if (isAch) {
            // AC11: payment_expired for ACH — log the event, retain Not Paid, no order status change
            this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, '');
        } else {
            this.addWebhookInfo(hook, CONSTANTS.PAYMENT_STATUS_NOTPAID, CONSTANTS.ORDER_STATUS_FAILED, true);

            var expiredOrder = OrderMgr.getOrder(hook.data.reference);
            if (expiredOrder && expiredOrder.paymentStatus !== Order.PAYMENT_STATUS_PAID) {
                var expiredOrderRef = expiredOrder;
                Transaction.wrap(function() {
                    expiredOrderRef.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
                });
            }
        }
    },

    /**
     * Refund failed event.
     * @param {Object} hook The gateway webhook data
     */
    paymentRefundDeclined: function(hook) {
        this.addWebhookInfo(hook, null, null);
    },

    /**
     * Charge void failed event.
     * @param {Object} hook The gateway webhook data
     */
    paymentVoidDeclined: function(hook) {
        this.addWebhookInfo(hook, null, null);
    },

    /**
     * Payment capture pending event.
     * For MB WAY: shopper approved in banking app — confirm the order and mark payment as not yet settled.
     * For all other methods: generic webhook info logging.
     * @param {Object} hook The gateway webhook data
     */
    paymentCapturePending: function(hook) {
        this.addWebhookInfo(hook, null, null);
    },

    /**
     * Payment refund pending event.
     * @param {Object} hook The gateway webhook data
     */
    paymentRefundPending: function(hook) {
        this.addWebhookInfo(hook, null, null);
    },

    /**
     * Bank account updated event (ACH — AC18).
     * Logs the event to Order Notes and deletes the stored Plaid processor token
     * from the customer Profile so it cannot be reused after the bank account changes.
     * @param {Object} hook The gateway webhook data
     */
    bankAccountUpdated: function(hook) {
        this.addWebhookInfo(hook, null, null);

        var order = OrderMgr.getOrder(hook.data.reference);
        if (order && order.getCustomer() && order.getCustomer().isRegistered()) {
            var achHelper = require('*/cartridge/scripts/helpers/achHelper');
            achHelper.deleteProcessorToken(order.getCustomer());
        }
    },

    /**
     * The payment ids recorded on the order a webhook is about, read before the
     * event is applied: the event handlers record the event's own payment id.
     * @param {Object} hook The gateway webhook data
     * @returns {Array<string>} The recorded payment ids
     */
    getFundingPaymentIds: function(hook) {
        var order = hook && hook.data && hook.data.reference ? OrderMgr.getOrder(hook.data.reference) : null;

        return getRecordedPaymentIds(order);
    },

    /**
     * A payment that goes through after its order failed (the shopper came back
     * on the failure URL, then the bank confirmed the payment): the order was
     * never placed and never will be, so the money is given back.
     * @param {Object} hook The gateway webhook data
     * @param {dw.order.Order} order The failed order
     */
    releaseFailedOrderPayment: function(hook, order) {
        if (hook.type !== 'payment_approved' && hook.type !== 'payment_captured') {
            return;
        }

        var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');
        // Read back: it may have been released already when the order was failed
        var payment = orderGuard.readPayment(hook.data.id);

        if (!payment) {
            require('dw/system/Logger').getLogger('checkoutcom').error('Payment {0} went through for failed order {1} but could not be read: check it on the Checkout.com Dashboard.', hook.data.id, order.getOrderNo());

            return;
        }

        if (payment.reference !== order.getOrderNo() || ['Authorized', 'Captured', 'Partially Captured', 'Paid'].indexOf(payment.status) === -1) {
            return;
        }

        var released = orderGuard.reversePayment(payment, order.getOrderNo());

        Transaction.wrap(function() {
            order.addNote('Checkout.com', 'Payment ' + payment.id + ' (' + payment.status + ') went through after this order failed. '
                + (released ? 'It was released (voided or refunded).' : 'It could not be released: void or refund it on the Checkout.com Dashboard.'));
        });
    },

    /**
     * An order placed with a pending payment is not exported until it is paid.
     * Its approval or capture releases it for export; a decline, expiry or
     * cancellation cancels it, so it is never fulfilled without payment.
     * Runs after the event's own handler, with the payment ids the order had
     * recorded before it: only the payment the order was placed on releases it,
     * and only once Checkout.com confirms that payment pays the order now.
     * @param {Object} hook The gateway webhook data
     * @param {Array<string>} [fundingIds] The payment ids recorded before the event (getFundingPaymentIds)
     */
    settleAwaitingOrder: function(hook, fundingIds) {
        var order = hook && hook.data && hook.data.reference ? OrderMgr.getOrder(hook.data.reference) : null;

        if (order && order.getStatus().getValue() === Order.ORDER_STATUS_FAILED) {
            this.releaseFailedOrderPayment(hook, order);

            return;
        }

        if (!order || order.getExportStatus().getValue() !== Order.EXPORT_STATUS_NOTEXPORTED) {
            return;
        }

        var status = order.getStatus().getValue();
        var recorded = fundingIds || getRecordedPaymentIds(order);

        if ((status !== Order.ORDER_STATUS_NEW && status !== Order.ORDER_STATUS_OPEN) || !isOrderPayment(order, hook, recorded)) {
            return;
        }

        if (hook.type === 'payment_approved' || hook.type === 'payment_captured') {
            // The event alone proves nothing about the payment's current state (an
            // out-of-order or repeated delivery): it is read back and must pay
            // this order, approved and Authorized or Captured, for its amount
            var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');
            var payment = orderGuard.readPayment(hook.data.id);

            if (!orderGuard.isPaymentFor(order, payment)) {
                return;
            }

            Transaction.wrap(function() {
                if (recorded.length === 0) {
                    // Nothing recorded yet (a lost write at placement): this payment funds the order
                    var instruments = order.getPaymentInstruments(flowConfig.PAYMENT_METHOD_ID).toArray();
                    var instrument = instruments.length > 0 ? instruments[0] : order.getPaymentInstruments().toArray()[0];

                    if (instrument && !instrument.paymentTransaction.transactionID) {
                        instrument.paymentTransaction.setTransactionID(payment.id);
                    }
                }

                order.setExportStatus(Order.EXPORT_STATUS_READY);
            });

            return;
        }

        var failed = ['payment_declined', 'payment_expired', 'payment_canceled', 'payment_voided'];

        if (failed.indexOf(hook.type) !== -1 && order.paymentStatus !== Order.PAYMENT_STATUS_PAID) {
            Transaction.wrap(function() {
                OrderMgr.cancelOrder(order);
                order.setConfirmationStatus(Order.CONFIRMATION_STATUS_NOTCONFIRMED);
            });
        }
    },
};

/**
 * Module exports
 */
module.exports = eventsHelper;
