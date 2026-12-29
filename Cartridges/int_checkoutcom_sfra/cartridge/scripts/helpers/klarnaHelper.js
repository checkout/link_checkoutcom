'use strict';

/* API Includes */
var OrderMgr = require('dw/order/OrderMgr');

/** Utility **/
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');
var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');

/** Checkout Data Configuration File **/
var constants = require('*/cartridge/config/constants');
var Logger = require('dw/system/Logger').getLogger('ckoPayments');

/**
 * Utility functions.
 */
var klarnaHelper = {
    /**
     * Handle the payment request.
     * @param {Object} paymentData The payment data
     * @param {string} processorId The processor ID
     * @param {string} orderNumber The order number
     * @returns {boolean} The request success or failure
     */
    handleRequest: function(paymentData, processorId, orderNumber) {
        var order = OrderMgr.getOrder(orderNumber);
        // Load the order information
        var gatewayResponse = null;
        var gatewayRequest = null;
        var rawIP = ckoHelper.getHost();
        var formattedIP = ckoHelper.formatCustomerIP(rawIP);
        var Site = require('dw/system/Site');
        var ckoProcessingChannelId = Site.getCurrent().getCustomPreferenceValue('ckoProcessingChannelId')
        // If the request is valid, process the response
        try {
            var errorMessage;
            if (paymentData) {
                var requestData = JSON.parse(paymentData);
                gatewayRequest = {
                    payment_context_id: requestData.paymentContext_id,
                    processing_channel_id: ckoProcessingChannelId,
                    reference: order.orderNo,
                    customer: ckoHelper.getCustomer(order),
                    capture: ckoHelper.getValue(constants.CKO_AUTO_CAPTURE),
                    risk: {
                        enabled: ckoHelper.getValue(constants.CKO_ENABLE_RISK_FLAG),
                        device: {
                            network: formattedIP
                        }
                    },
                    metadata: ckoHelper.getMetadata({}, processorId),
                };

                if (ckoHelper.getValue(constants.CKO_AUTO_CAPTURE) === true) {
                    gatewayRequest.capture_on = ckoHelper.getCaptureTime();
                }

                // Log the payment request data
                ckoHelper.log(processorId + ' ' + ckoHelper._('cko.request.data', 'cko'), gatewayRequest);

                // Perform the request to the payment gateway
                gatewayResponse = ckoHelper.gatewayClientRequest('cko.card.charge.' + ckoHelper.getValue(constants.CKO_MODE) + '.service', gatewayRequest, 'POST');

                var responseData = this.handleResponse(gatewayResponse);
                if (!responseData.error) {
                    var transactionID = responseData.transactionID;

                    var verifyServiceResponse = ckoHelper.gatewayClientRequest(
                        'cko.verify.charges.' + ckoHelper.getValue(constants.CKO_MODE) + '.service',
                        { paymentToken: transactionID }
                    );

                    if (verifyServiceResponse && verifyServiceResponse.id) {
                        // Approved and paid (or pending), for this order, in its amount and currency
                        if (orderGuard.isPaymentFor(order, verifyServiceResponse, { allowPending: true })) {
                            // A pending payment has not paid yet: the order is not exported until it is
                            responseData.awaitingPayment = verifyServiceResponse.status === 'Pending';
                            responseData.riskFlagged = orderGuard.isRiskFlagged(verifyServiceResponse);

                            return responseData;
                        }
                        errorMessage = 'Klarna payment ' + transactionID + ' (' + verifyServiceResponse.amount + ' ' + verifyServiceResponse.currency + ', ' + verifyServiceResponse.status + ', approved=' + verifyServiceResponse.approved + ', reference=' + verifyServiceResponse.reference + ') does not pay the order ' + order.orderNo + ' (' + ckoHelper.getAmount(order) + ' ' + order.getCurrencyCode() + '). Released.';
                        Logger.error(errorMessage);

                        if (orderGuard.isLive(verifyServiceResponse)) {
                            orderGuard.reversePayment(verifyServiceResponse, order.orderNo);
                        }
                    } else {
                        errorMessage = 'The Klarna payment authorization for the order:' + order.orderNo + ' is failed. Transaction ID:' + transactionID;
                        Logger.error(errorMessage);
                    }
                }
            }
            return {
                error: true,
                errorMessage: errorMessage,
            };

            // Process the response
        } catch (error) {
            Logger.error('Error While Authorizing the klarna payment request for the order: ' + order.orderNo + '. Error Details: ' + error.message);

            return {
                error: true,
            };
        }
    },

    /**
     * Handle the payment response. A Klarna payment is accepted as Pending, with
     * no reference: whether it pays the order is told by the payment read back,
     * not by the fields of this response.
     * @param {Object} gatewayResponse The gateway response data
     * @returns {Object} The payment success or failure
     */
    handleResponse: function(gatewayResponse) {
        // Prepare the result
        var result = {
            error: !gatewayResponse || typeof gatewayResponse !== 'object' || !gatewayResponse.id,
            redirectUrl: false,
        };

        if (gatewayResponse) {
            result.transactionID = gatewayResponse.id ? gatewayResponse.id : '';
        }

        return result;
    },
};

/**
 * Module exports
 */
module.exports = klarnaHelper;
