'use strict';

var server = require('server');
var collections = require('*/cartridge/scripts/util/collections');

var PaymentInstrument = require('dw/order/PaymentInstrument');
var PaymentMgr = require('dw/order/PaymentMgr');
var PaymentStatusCodes = require('dw/order/PaymentStatusCodes');
var Resource = require('dw/web/Resource');
var Transaction = require('dw/system/Transaction');
var Logger = require('dw/system/Logger');

/** CKO Util */
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');
var cardHelper = require('*/cartridge/scripts/helpers/cardHelper');
var Site = require('dw/system/Site');

/** Checkout Data Configuration File **/
var constants = require('*/cartridge/config/constants');

/**
 * Creates a token. This should be replaced by utilizing a tokenization provider
 * @param {Object} paymentData The data of the payment
 * @returns {Object|null} The token (sourceId) and the card's bin, or null when Checkout.com gives none
 */
function createToken(paymentData) {
    var requestData = {
        source: {
            type: 'card',
            number: paymentData.cardNumber.toString(),
            expiry_month: paymentData.expirationMonth,
            expiry_year: paymentData.expirationYear,
            name: paymentData.name,
        },
        currency: Site.getCurrent().getDefaultCurrency(),
        risk: { enabled: ckoHelper.getValue(constants.CKO_ENABLE_RISK_FLAG) },
        billing_descriptor: ckoHelper.getBillingDescriptor(),
        customer: {
            name: paymentData.name,
            email: paymentData.email,
        },
    };

    // The same channel as the payment (cardHelper.buildRequest)
    var processingChannelId = ckoHelper.getValue(constants.CKO_PROCESSING_CHANNEL_ID);

    if (processingChannelId) {
        requestData.processing_channel_id = processingChannelId;
    }

    var idResponse = ckoHelper.gatewayClientRequest(
        'cko.card.charge.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
        requestData
    );

    // A refused request is answered with its HTTP status (401, 422, ...), not a payment
    if (idResponse && idResponse.source && idResponse.source.id) {
        return { sourceId: idResponse.source.id, bin: idResponse.source.bin };
    }

    Logger.getLogger('checkoutcom').error(
        'The card could not be saved: Checkout.com gave no token for it ({0}).',
        typeof idResponse === 'object' && idResponse ? 'payment status ' + idResponse.status : 'HTTP status ' + idResponse
    );

    return null;
}

/**
 * Verifies that entered credit card information is a valid card. If the information is valid a
 * credit card payment instrument is created
 * @param {dw.order.Basket} basket Current users's basket
 * @param {Object} paymentInformation - the payment information
 * @param {string} paymentMethodID - paymentmethodID
 * @param {Object} req the request object
 * @return {Object} returns an error object
 */
function Handle(basket, paymentInformation, paymentMethodID, req) {
    var currentBasket = basket;
    var cardErrors = {};
    var cardNumber = paymentInformation.cardNumber.value;
    var cardSecurityCode = paymentInformation.securityCode.value;
    var expirationMonth = paymentInformation.expirationMonth.value;
    var expirationYear = paymentInformation.expirationYear.value;
    var serverErrors = [];
    var creditCardStatus;


    var cardType = paymentInformation.cardType.value;
    var paymentCard = PaymentMgr.getPaymentCard(cardType);

    // Validate payment instrument
    if (paymentMethodID === PaymentInstrument.METHOD_CREDIT_CARD) {
        var creditCardPaymentMethod = PaymentMgr.getPaymentMethod(PaymentInstrument.METHOD_CREDIT_CARD);
        var paymentCardValue = PaymentMgr.getPaymentCard(paymentInformation.cardType.value);

        var applicablePaymentCards = creditCardPaymentMethod.getApplicablePaymentCards(
            req.currentCustomer.raw,
            req.geolocation.countryCode,
            null
        );

        if (!applicablePaymentCards.contains(paymentCardValue)) {
            // Invalid Payment Instrument
            var invalidPaymentMethod = Resource.msg('error.payment.not.valid', 'checkout', null);
            return { fieldErrors: [], serverErrors: [invalidPaymentMethod], error: true };
        }
    }

    if (paymentInformation.creditCardToken) {
        // A saved card: its security code is required and checked here too, the
        // checkout page's own check is not enforcement
        if (!cardHelper.isValidSecurityCode(cardSecurityCode, cardType)) {
            cardErrors[paymentInformation.securityCode.htmlName] = Resource.msg('error.invalid.security.code', 'creditCard', null);

            return { fieldErrors: [cardErrors], serverErrors: serverErrors, error: true };
        }
    } else {
        if (paymentCard) {
            creditCardStatus = paymentCard.verify(
                expirationMonth,
                expirationYear,
                cardNumber,
                cardSecurityCode
            );

            // Validate Mada Card
        } else {
            cardErrors[paymentInformation.cardNumber.htmlName] =
                Resource.msg('error.invalid.card.number', 'creditCard', null);

            return { fieldErrors: [cardErrors], serverErrors: serverErrors, error: true };
        }

        if (creditCardStatus.error) {
            collections.forEach(creditCardStatus.items, function(item) {
                switch (item.code) {
                    case PaymentStatusCodes.CREDITCARD_INVALID_CARD_NUMBER:
                        cardErrors[paymentInformation.cardNumber.htmlName] =
                            Resource.msg('error.invalid.card.number', 'creditCard', null);
                        break;

                    case PaymentStatusCodes.CREDITCARD_INVALID_EXPIRATION_DATE:
                        cardErrors[paymentInformation.expirationMonth.htmlName] =
                            Resource.msg('error.expired.credit.card', 'creditCard', null);
                        cardErrors[paymentInformation.expirationYear.htmlName] =
                            Resource.msg('error.expired.credit.card', 'creditCard', null);
                        break;

                    case PaymentStatusCodes.CREDITCARD_INVALID_SECURITY_CODE:
                        cardErrors[paymentInformation.securityCode.htmlName] =
                            Resource.msg('error.invalid.security.code', 'creditCard', null);
                        break;
                    default:
                        serverErrors.push(
                            Resource.msg('error.card.information.error', 'creditCard', null)
                        );
                }
            });

            return { fieldErrors: [cardErrors], serverErrors: serverErrors, error: true };
        }
    }

    Transaction.wrap(function() {
        currentBasket.removeAllPaymentInstruments();


        var paymentInstrument = currentBasket.createPaymentInstrument(
            PaymentInstrument.METHOD_CREDIT_CARD, currentBasket.totalGrossPrice
        );

        paymentInstrument.setCreditCardHolder(currentBasket.billingAddress.fullName);
        paymentInstrument.setCreditCardNumber(cardNumber);
        paymentInstrument.setCreditCardType(cardType);
        paymentInstrument.setCreditCardExpirationMonth(expirationMonth);
        paymentInstrument.setCreditCardExpirationYear(expirationYear);

        // Create card token if save card is true
        var creditCardBin;
        if (paymentInformation.saveCard.value) {
            var paymentForm = server.forms.getForm('creditCard');
            // Clear form before saving values, these are used in token creation
            paymentForm.clear();

            paymentForm.cardOwner.value = currentBasket.billingAddress.fullName;
            paymentForm.cardNumber.value = paymentInformation.cardNumber.value;
            paymentForm.cardType.value = paymentInformation.cardType.value;
            paymentForm.expirationMonth.value = paymentInformation.expirationMonth.value;
            paymentForm.expirationYear.value = paymentInformation.expirationYear.value;

            var creditCardToken;
            if (paymentInformation.creditCardToken) {
                creditCardToken = paymentInformation.creditCardToken;
                creditCardBin = paymentInformation.cardBin;
            } else {
                var tokenResult = createToken({
                    name: currentBasket.billingAddress.fullName,
                    cardNumber: paymentInformation.cardNumber.value,
                    cardType: paymentInformation.cardType.value,
                    expirationMonth: paymentInformation.expirationMonth.value,
                    expirationYear: paymentInformation.expirationYear.value,
                    email: basket.getCustomerEmail(),
                });

                // Without a token the card is not saved, and is charged by its number
                if (tokenResult) {
                    creditCardToken = tokenResult.sourceId;
                    creditCardBin = tokenResult.bin;
                }
            }

            if (creditCardToken) {
                paymentInstrument.setCreditCardToken(creditCardToken);
            }
        } else if (paymentInformation.creditCardToken) {
            // A saved card is charged by its token, whether or not "save card" is ticked
            paymentInstrument.setCreditCardToken(paymentInformation.creditCardToken);
            creditCardBin = paymentInformation.cardBin;
        }
        // The CVV is needed by the authorization (place order) only: it waits in the
        // session, never in the payment data stored on the basket and its order
        cardHelper.holdSecurityCode(cardSecurityCode);
        paymentInstrument.custom.ckoPaymentData = JSON.stringify({
            storedPaymentUUID: paymentInformation.storedPaymentUUID,
            saveCard: paymentInformation.saveCard.value,
            type: paymentInformation.cardType.value,
            customerNo: req.currentCustomer.raw.registered ? req.currentCustomer.profile.customerNo : null,
            storedCard: !!paymentInformation.creditCardToken,
            cardBin: creditCardBin,
        });
    });

    return { fieldErrors: cardErrors, serverErrors: serverErrors, error: false };
}

/**
 * Authorizes a payment using a credit card. Customizations may use other processors and custom
 *      logic to authorize credit card payment.
 * @param {number} orderNumber - The current order's number
 * @param {dw.order.PaymentInstrument} paymentInstrument -  The payment instrument to authorize
 * @param {dw.order.PaymentProcessor} paymentProcessor -  The payment processor of the current
 *      payment method
 * @return {Object} returns an error object
 */
function Authorize(orderNumber, paymentInstrument, paymentProcessor) {
    var serverErrors = [];
    var fieldErrors = {};
    var error = false;

    var ckoPaymentRequest = null;

    try {
        ckoPaymentRequest = cardHelper.handleRequest(orderNumber, paymentInstrument, paymentProcessor);

        // Handle errors
        if (ckoPaymentRequest.error) {
            error = true;
            serverErrors.push(
                ckoHelper.getPaymentFailureMessage()
            );
        }

        // A webhook may update the order at the same moment: a write conflict here
        // must not turn an approved payment into a failed order
        orderGuard.recordTransaction(orderNumber, paymentInstrument, paymentProcessor, ckoPaymentRequest.transactionID);
    } catch (e) {
        error = true;
        serverErrors.push(
            Resource.msg('error.technical', 'checkout', null)
        );
    }

    // The security code was for this request only: forget it whatever the outcome,
    // and drop one a basket from before this change still carries in its data
    cardHelper.takeSecurityCode();
    try {
        var paymentData = JSON.parse(paymentInstrument.custom.ckoPaymentData || '{}');

        if (paymentData.securityCode) {
            delete paymentData.securityCode;
            Transaction.wrap(function() {
                paymentInstrument.custom.ckoPaymentData = JSON.stringify(paymentData); // eslint-disable-line no-param-reassign
            });
        }
    } catch (e) {
        // If parsing fails, clear the data to prevent any sensitive information leakage
        Transaction.wrap(function() {
            paymentInstrument.custom.ckoPaymentData = ''; // eslint-disable-line no-param-reassign
        });
    }

    // On error the caller fails the order, after releasing any payment Checkout.com took for it
    // eslint-disable-next-line
    return { fieldErrors: fieldErrors, serverErrors: serverErrors, error: error, redirectUrl: ckoPaymentRequest ? ckoPaymentRequest.redirectUrl : null, riskFlagged: !!ckoPaymentRequest && !!ckoPaymentRequest.riskFlagged };
}

exports.Handle = Handle;
exports.Authorize = Authorize;
exports.createToken = createToken;
