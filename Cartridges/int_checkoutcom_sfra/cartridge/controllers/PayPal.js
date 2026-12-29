/* eslint-disable no-undef */

'use strict';

var server = require('server');
var BasketMgr = require('dw/order/BasketMgr');
var TaxMgr = require('dw/order/TaxMgr');
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');
var csrfProtection = require('*/cartridge/scripts/middleware/csrf');
var constants = require('*/cartridge/config/constants');
var payPalHelper = require('*/cartridge/scripts/helpers/payPalHelper');
var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
var URLUtils = require('dw/web/URLUtils');
var Site = require('dw/system/Site');
var Resource = require('dw/web/Resource');
var Logger = require('dw/system/Logger').getLogger('checkoutcom');

/**
 * Set request data for PayPal context service
 * @param {Object} basket - The basket object containing order details
 * @param {string} shippingPreference - Shipping Preference get from files or set provided address
 * @returns {Object} requestData - The formatted request data for PayPal
 */
function setRequestData(basket, shippingPreference) {
    var amountToBePaid = basket.totalGrossPrice.value;
    var shippingAddress = basket.shipments[0].shippingAddress;
    var shippingCost = basket.adjustedShippingTotalGrossPrice.value;
    var processingChannelId = Site.getCurrent().getCustomPreferenceValue('ckoProcessingChannelId');

    var currencyCode = basket.getCurrencyCode();
    // In the currency's own minor units (none for JPY), as the order amount
    var toMinorUnits = function(value) {
        return Number(ckoHelper.getFormattedPrice(Number(value).toFixed(2), currencyCode));
    };

    var requestData = {
        source: {
            type: 'paypal',
        },
        currency: currencyCode,
        payment_type: 'Regular',
        authorization_type: 'Final',
        amount: toMinorUnits(amountToBePaid),
        capture: true,
        processing: {
            shipping_amount: toMinorUnits(shippingCost),
            shipping_preference: shippingPreference,
        },
        items: [],
        processing_channel_id: processingChannelId,
    };

    if (shippingPreference === 'set_provided_address') {
        requestData.shipping = {
            first_name: shippingAddress.firstName,
            address: {
                address_line1: shippingAddress.address1,
                city: shippingAddress.city,
                state: shippingAddress.stateCode,
                zip: shippingAddress.postalCode,
                country: shippingAddress.countryCode.value,
            },
        };
    }

    // On a site whose prices include tax, the tax is already in them
    var addTax = TaxMgr.getTaxationPolicy() === TaxMgr.TAX_POLICY_NET;
    var subTotal = 0;
    ckoHelper.getContextItems(basket, requestData.amount, addTax).forEach(function(item) {
        subTotal += item.unitPrice * item.quantity;
        requestData.items.push({
            name: item.name,
            unit_price: item.unitPrice,
            quantity: item.quantity,
        });
    });
    // Adjust shipping price to accomodate the rounding off error
    if (subTotal + requestData.processing.shipping_amount !== requestData.amount) {
        requestData.processing.shipping_amount = requestData.amount - subTotal;
    }

    return requestData;
}

/**
 * The shopper's email and shipping address from an approved payment context. The
 * customer object is not always there: the name is then the shipping one, and the
 * email the account's when the shopper is logged in.
 * @param {Object} context The payment context read back from Checkout.com
 * @param {Object} [profile] The logged in shopper's profile
 * @returns {Object} email (empty when unknown) and address
 */
function getShopper(context, profile) {
    var request = context.payment_request || {};
    var source = request.source || {};
    var holder = source.account_holder || {};
    var customer = request.customer || context.customer || {};
    var shipping = request.shipping || {};
    var address = shipping.address || {};
    var phone = address.phone || shipping.phone || customer.phone || {};
    var names = String(customer.name || '').split(' ');

    return {
        email: customer.email || holder.email || (profile && profile.email) || '',
        address: {
            firstName: shipping.first_name || names[0] || holder.first_name || '',
            lastName: shipping.last_name || names.slice(1).join(' ') || holder.last_name || '',
            address1: address.address_line1 || '',
            address2: address.address_line2 || '',
            city: address.city || '',
            postalCode: address.zip || '',
            countryCode: address.country || '',
            phone: phone.number || '',
            stateCode: address.state || '',
        },
    };
}

/**
 * The field names of a response, without their values (personal data), for the log.
 * @param {*} value The response, or a part of it
 * @returns {*} The same structure, with the type of each value
 */
function describeFields(value) {
    if (Array.isArray(value)) {
        return value.slice(0, 1).map(describeFields);
    }

    if (!value || typeof value !== 'object') {
        return value === null || value === '' ? 'empty' : typeof value;
    }

    return Object.keys(value).reduce(function(fields, key) {
        fields[key] = describeFields(value[key]); // eslint-disable-line no-param-reassign

        return fields;
    }, {});
}

/**
 * Handles Checkout.com Create Order Context API request
 * @returns {string} The controller response
 */
server.post('CreateOrder', csrfProtection.validateAjaxRequest, function(req, res, next) {
    var shippingPreference = req.form.getFromFile || 'set_provided_address';
    var currentBasket = BasketMgr.getCurrentBasket();

    if (!currentBasket) {
        res.json({
            error: true,
        });
        return next();
    }

    var requestData = setRequestData(currentBasket, shippingPreference);
    var responseData;

    if (!requestData || Object.keys(requestData).length === 0) {
        res.json({
            error: true,
            message: Resource.msg('cko.paypal.invalid.request.data', 'cko', null),
        });
        return next();
    }

    responseData = ckoHelper.createContext('cko.payment.contexts.' + ckoHelper.getValue(constants.CKO_MODE) + '.service', requestData, 'POST');

    if (responseData.status === 'OK') {
        // Bind the payment context to this session: OnApprove and ExpressCheckout
        // accept only this id. A flat value: session.privacy keeps primitives only
        session.privacy.ckoPayPalContextId = responseData.object.id;

        res.json({
            success: true,
            id: responseData.object.id,
            partner_metadata: responseData.object.partner_metadata,
        });
    } else if (responseData.status === 'SERVICE_UNAVAILABLE') {
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            status: responseData.status,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
    } else {
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
    }
    return next();
});

server.get('OnApprove', function(req, res, next) {
    var reqData = req.querystring ? req.querystring : '';
    var responseData;

    // Verify that the payment context ID belongs to the current session
    if (empty(reqData) || !reqData.id) {
        res.json({
            error: true,
            message: Resource.msg('error.paypal.invalid.context', 'cko', null),
        });
        return next();
    }

    // Check that the requested payment context matches the one stored in this session
    var storedContextId = session.privacy.ckoPayPalContextId || null;
    if (!storedContextId || reqData.id !== storedContextId) {
        res.json({
            error: true,
            message: Resource.msg('error.paypal.invalid.context', 'cko', null),
        });
        return next();
    }

    if (!empty(reqData)) {
        try {
            responseData = ckoHelper.createContext('cko.payment.contexts.' + ckoHelper.getValue(constants.CKO_MODE) + '.service', { id: reqData.id, isPayPalApprove: true }, 'GET');
        } catch (e) {
            res.json({
                error: true,
                message: Resource.msg('error.paypal.invalid.context', 'cko', null),
            });
            return next();
        }
    }

    if (responseData && responseData.status === 'OK') {
        // Only what the browser needs: it adds the context id and posts it back with the
        // payment form, and the server uses nothing else from it (payPalHelper)
        res.json({
            success: true,
            response: {
                id: responseData.object.id,
                status: responseData.object.status,
            },
        });
    } else if (responseData && responseData.status === 'SERVICE_UNAVAILABLE') {
        res.json({
            error: true,
            status: responseData.status,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
    } else {
        res.json({
            error: true,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
    }

    return next();
});

server.post('ExpressCheckout', server.middleware.https, csrfProtection.validateAjaxRequest, function(req, res, next) {
    var expressCheckoutHelper = require('*/cartridge/scripts/helpers/expressCheckoutHelper');
    var currentBasket = BasketMgr.getCurrentBasket();
    var result = {};
    var response;
    var paymentContextId = req.form.paymentContextId;

    // The gates of the standard PlaceOrder
    if (!expressCheckoutHelper.canOrder(req, currentBasket, 'CHECKOUTCOM_PAYPAL')) {
        Logger.error('PayPal express checkout refused: no basket, express PayPal is off, the session is blocked, or a product is offline');
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    // Verify that the payment context ID belongs to the current session
    var storedContextId = session.privacy.ckoPayPalContextId || null;
    if (!storedContextId || paymentContextId !== storedContextId) {
        Logger.error('PayPal express checkout refused: the payment context is not the one of this session');
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            message: Resource.msg('error.paypal.invalid.context', 'cko', null),
        });
        return next();
    }

    try {
        response = ckoHelper.createContext('cko.payment.contexts.' + ckoHelper.getValue(constants.CKO_MODE) + '.service', { id: paymentContextId, isPayPalApprove: true }, 'GET');
    } catch (e) {
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            message: Resource.msg('error.paypal.invalid.context', 'cko', null),
        });
        return next();
    }

    if (response.status !== 'OK') {
        Logger.error('PayPal express checkout refused: the payment context could not be read ({0})', response.status);
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            status: response.status,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
        return next();
    }
    var responseData = response.object;
    responseData.paymentContext_id = paymentContextId;
    var ckoPayPalData = JSON.stringify(responseData);
    var shopper = getShopper(responseData, req.currentCustomer && req.currentCustomer.profile);

    if (!shopper.email || !shopper.address.address1 || !shopper.address.countryCode) {
        Logger.error('PayPal express checkout refused: no email or shipping address in the payment context. Fields received: {0}', JSON.stringify(describeFields(responseData)));
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            message: Resource.msg('error.paypal.service.unavailable', 'cko', null),
        });
        return next();
    }

    var emailAddress = shopper.email;
    result.address = shopper.address;

    result.shippingBillingSame = true;
    // The method the PayPal amount was calculated with, not the site's default
    result.shippingMethod = currentBasket.defaultShipment.shippingMethodID;

    COHelpers.copyShippingAddressToShipment(
        result,
        currentBasket.defaultShipment
    );

    COHelpers.recalculateBasket(currentBasket);

    if (!expressCheckoutHelper.isBasketValid(currentBasket)) {
        Logger.error('PayPal express checkout refused: the basket is not valid (stock, coupons, tax or shipping address)');
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    if (!ckoPayPalData) {
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    var order = payPalHelper.setPaymentData(req, ckoPayPalData, result.address, emailAddress);

    if (!order) {
        Logger.error('PayPal express checkout refused: no order created (PayPal does not apply to this shopper, country or amount)');
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null),
        });
        return next();
    }

    // Fraud detection before the payment is authorized, as PlaceOrder
    var fraudDetectionStatus = orderGuard.screenOrder(req, currentBasket, order);

    if (fraudDetectionStatus.status === 'fail') {
        Logger.error('PayPal express checkout refused: fraud detection, order {0}', order.orderNo);
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            cartError: true,
            redirectUrl: URLUtils.url('Error-ErrorCode', 'err', fraudDetectionStatus.errorCode).toString(),
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    var handlePaymentResult = COHelpers.handlePayments(order, order.orderNo);

    if (handlePaymentResult.error === true) {
        Logger.error('PayPal express checkout refused: the payment failed, order {0}', order.orderNo);
        ckoHelper.restoreBasket();
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    if (handlePaymentResult.redirectUrl) {
        ckoHelper.restoreBasket();
        res.json({
            success: true,
            redirectUrl: handlePaymentResult.redirectUrl,
        });
        return next();
    }

    // A pending PayPal payment: placed, but not exported until it is paid
    var placeOrderResult = orderGuard.placeOrder(order, fraudDetectionStatus, { awaitingPayment: !!handlePaymentResult.awaitingPayment, riskFlagged: !!handlePaymentResult.riskFlagged });

    if (placeOrderResult.error) {
        Logger.error('PayPal express checkout refused: order {0} could not be placed', order.orderNo);
        // Not placed: failed first, and only then is its payment released (one
        // placed by a concurrent request keeps it)
        orderGuard.failAndRelease(order);
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null),
        });
        return next();
    }

    if (order.getCustomerEmail() && !placeOrderResult.alreadyPlaced) {
        COHelpers.sendConfirmationEmail(order, req.locale.id);
    }
    ckoHelper.restoreBasket();
    res.json({
        error: false,
        orderID: order.orderNo,
        orderToken: order.orderToken,
        continueUrl: URLUtils.url('Order-Confirm').toString(),
    });

    return next();
});

module.exports = server.exports();
