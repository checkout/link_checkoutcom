'use strict';

/* API Includes */
var OrderMgr = require('dw/order/OrderMgr');
var Logger = require('dw/system/Logger').getLogger('checkoutcom');

/** Utility **/
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');

/** Checkout Data Configuration File **/
var constants = require('*/cartridge/config/constants');

/**
 * Utility functions.
 */
var applePayHelper = {
    /**
     * Handle the payment request.
     * @param {Object} paymentData The payment data
     * @param {string} processorId The processor ID
     * @param {string} orderNumber The order number
     * @returns {boolean} The request success or failure
     */
    handleRequest: function(paymentData, processorId, orderNumber) {
        // Load the order information
        var order = OrderMgr.getOrder(orderNumber);
        var gatewayResponse = null;
        var gatewayRequest = null;
        var paymentInstruments = order.getPaymentInstruments();
        var paymentInstrumentAmount = paymentInstruments[paymentInstruments.length - 1].getPaymentTransaction().getAmount().getValue().toFixed(2);
        var rawIP = ckoHelper.getHost();
        var formattedIP = ckoHelper.formatCustomerIP(rawIP);

        // Prepare the parameters
        var tokenRequest = {
            type: 'applepay',
            token_data: paymentData,
        };

        // Log the payment token request data
        ckoHelper.log(processorId + ' ' + ckoHelper._('cko.tokenrequest.data', 'cko'), tokenRequest);

        // Perform the request to the payment gateway
        var tokenResponse = ckoHelper.gatewayClientRequest(
            'cko.network.token.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
            JSON.stringify(tokenRequest)
        );

        // If the request is valid, process the response
        if (tokenResponse && Object.prototype.hasOwnProperty.call(tokenResponse, 'token')) {
            var cardBin;
            var madaCard;
            var metadata = ckoHelper.getMetadata({}, processorId);
            if (tokenResponse.bin) {
                cardBin = tokenResponse.bin;
                madaCard = ckoHelper.isMadaCard(cardBin, { type: 'applePay' });

                if (madaCard === true) {
                    metadata = ckoHelper.getMetadata({ type: 'mada' }, processorId);
                } else {
                    metadata = ckoHelper.getMetadata({}, processorId);
                }
            }

            var customer = ckoHelper.getCustomer(order);
            var source = {
                type: 'token',
                token: tokenResponse.token,
            };
            if (order.billingAddress && order.billingAddress.getPhone()) {
                var phone = {
                    number: order.billingAddress.getPhone()
                };
                source.phone = phone;
                customer.phone = phone;
            }

            var billingAddress = order.getBillingAddress();
            if (billingAddress) {
                source.billing_address = ckoHelper.getFormattedBillingAddress(billingAddress);
            }

            gatewayRequest = {
                source: source,
                amount: ckoHelper.getFormattedPrice(paymentInstrumentAmount, order.getCurrencyCode()),
                currency: order.getCurrencyCode(),
                reference: order.orderNo,
                capture: ckoHelper.getValue(constants.CKO_AUTO_CAPTURE),
                customer: customer,
                risk: {
                    device: {
                        network: formattedIP
                    }
                },
                billing_descriptor: ckoHelper.getBillingDescriptor(),
                shipping: ckoHelper.getShipping(order),
                metadata: metadata,
            };

            // Only when it is set: accounts with a single channel do not need it
            var processingChannelId = ckoHelper.getValue(constants.CKO_PROCESSING_CHANNEL_ID);

            if (processingChannelId) {
                gatewayRequest.processing_channel_id = processingChannelId;
            }

            if (ckoHelper.getValue(constants.CKO_AUTO_CAPTURE) === true) {
                gatewayRequest.capture_on = ckoHelper.getCaptureTime();
            }

            // Log the payment request data
            ckoHelper.log(processorId + ' ' + ckoHelper._('cko.request.data', 'cko'), gatewayRequest);

            // Perform the request to the payment gateway
            gatewayResponse = ckoHelper.gatewayClientRequest(
                'cko.card.charge.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
                gatewayRequest
            );
        } else {
            Logger.error('Apple Pay payment for order {0} failed: Checkout.com did not accept the wallet token.', orderNumber);
        }

        // Process the response
        var result = this.handleResponse(gatewayResponse);

        if (result.error && gatewayRequest) {
            Logger.error(
                'Apple Pay payment for order {0} failed: {1}',
                orderNumber,
                gatewayResponse && typeof gatewayResponse === 'object' ? [gatewayResponse.status, gatewayResponse.response_code, gatewayResponse.response_summary].join(' ') : 'HTTP ' + gatewayResponse
            );
        }

        return result;
    },

    /**
     * Handle the payment response.
     * @param {Object} gatewayResponse The gateway response data
     * @returns {Object} The payment success or failure
     */
    handleResponse: function(gatewayResponse) {
        // Prepare the result
        var result = {
            error: !ckoHelper.paymentSuccess(gatewayResponse),
            redirectUrl: false,
            transactionID: gatewayResponse && typeof gatewayResponse === 'object' ? gatewayResponse.id || null : null,
            payment: gatewayResponse && typeof gatewayResponse === 'object' ? gatewayResponse : null,
        };

        // Update customer data
        if (gatewayResponse) {
            ckoHelper.updateCustomerData(gatewayResponse);
        }

        return result;
    },
};

/**
 * Module exports
 */
module.exports = applePayHelper;
