"use strict";

function launchGooglePay() {

    jQuery(".google-pay-button").click(function () {

        var csrfToken = $('input[name="csrf_token"]').val();

        // Product pages are cached: the token in the page can be another session's
        var tokenUrl = $(".ckoTokenUrl").first().val();
        if (tokenUrl) {
            $.ajax({
                url: tokenUrl,
                method: "GET",
                async: false,
                cache: false,
                dataType: "json",
                success: function (e) {
                    csrfToken = (e && e.token) || csrfToken;
                }
            });
        }

        // Create basket for PDP. Waited for: the shipping methods below are the basket's
        var basketCreated = false;
        $.ajax({
            url: document.getElementById("ckoCreateBasketForPDP").value,
            async: false,
            data: {
                pid: jQuery('[id="ckoProductID"]').val(),
                csrf_token: csrfToken
            },
            method: "POST",
            success: function (e) {
                basketCreated = !!e && e.success === true;
            },
            error: function (e) {
                console.log(e);
            }
        });

        if (!basketCreated) {
            jQuery(".pdp-googlepay-error").show("fast", function () {
                setTimeout(function () {
                    jQuery(".pdp-googlepay-error").hide("fast");
                }, 7000);
            });
            return;
        }

        const apiConfig = {
            apiVersion: 2,
            apiVersionMinor: 0
        };

        const allowedCardNetworks = ["AMEX", "DISCOVER", "JCB", "MASTERCARD", "VISA"];
        const allowedAuthMethods = ["PAN_ONLY", "CRYPTOGRAM_3DS"];

        const tokenizationSpec = {
            type: "PAYMENT_GATEWAY",
            parameters: {
                gateway: "checkoutltd",
                gatewayMerchantId: jQuery('[id="ckoGatewayMerchantId"]').val()
            }
        };

        const cardPaymentMethod = {
            type: "CARD",
            parameters: {
                allowedAuthMethods: allowedAuthMethods,
                allowedCardNetworks: allowedCardNetworks
            }
        };

        const tokenizedCardPaymentMethod = {
            type: "TOKENIZED_CARD",
            parameters: {
                allowedAuthMethods: allowedAuthMethods,
                allowedCardNetworks: allowedCardNetworks
            }
        };

        const paymentMethod = Object.assign({}, cardPaymentMethod, {
            tokenizationSpecification: tokenizationSpec
        });

        const tokenizedPaymentMethod = Object.assign({}, tokenizedCardPaymentMethod, {
            tokenizationSpecification: tokenizationSpec
        });

        let discounts, productDiscountTotal;
        let paymentsClient = null;

        let shipMethods, shipCosts, salesTax, defaultShippingMethod, discountMap = [];

        // Fetch shipping + tax data
        $.ajax({
            url: document.getElementById("ckoGetShippingMethods").value,
            method: "POST",
            data: { csrf_token: csrfToken },
            success: function (e) {
                shipMethods = e.shipMethods;
                shipCosts = e.shipCosts;
                salesTax = e.salesTax;
                discounts = e.discounts;
                productDiscountTotal = e.productDiscountTotal;
            },
            error: function (e) {
                console.log(e);
            }
        });

        // Check if ready to pay
        getClient().isReadyToPay(Object.assign({}, apiConfig, {
            allowedPaymentMethods: [paymentMethod, tokenizedPaymentMethod]
        }))
        .then(function (e) {
            if (e.result) {
                (function () {
                    var req = buildRequest();
                    req.transactionInfo = {
                        totalPriceStatus: "NOT_CURRENTLY_KNOWN",
                        currencyCode: jQuery('[id="ckoGooglePayCurrency"]').val()
                    };
                    getClient().prefetchPaymentData(req);
                })();
            }
        })
        .catch(function (e) {
            console.log(e);
        });

        var paymentDataRequest = buildRequest();

        function getClient() {
            if (paymentsClient === null) {
                paymentsClient = new google.payments.api.PaymentsClient({
                    environment: jQuery('[id="ckoGooglePayEnvironment"]').val() === "PRODUCTION" ? "PRODUCTION" : "TEST",
                    merchantInfo: {
                        merchantName: jQuery('[id="ckoGooglePayMerchantName"]').val(),
                        merchantId: jQuery('[id="ckoGooglePayMerchantId"]').val()
                    },
                    paymentDataCallbacks: {
                        onPaymentAuthorized: onPaymentAuthorized,
                        onPaymentDataChanged: onPaymentDataChanged
                    }
                });
            }
            return paymentsClient;
        }

        function buildRequest() {
            const req = Object.assign({}, apiConfig);

            req.allowedPaymentMethods = [paymentMethod];
            req.transactionInfo = buildTransactionInfo();
            req.merchantInfo = { merchantName: jQuery('[id="ckoGooglePayMerchantName"]').val(), merchantId: jQuery('[id="ckoGooglePayMerchantId"]').val() };
            req.emailRequired = true;

            req.callbackIntents = [
                "SHIPPING_ADDRESS",
                "SHIPPING_OPTION",
                "PAYMENT_AUTHORIZATION"
            ];

            req.shippingAddressRequired = true;
            req.shippingAddressParameters = { phoneNumberRequired: true };
            req.shippingOptionRequired = true;

            return req;
        }

        function buildTransactionInfo(selectedShipping) {

            var subtotal;
            var isGrossPricing = $('#isGrossPricing').val() === 'true';

            if (productDiscountTotal) {
                subtotal =
                    parseFloat(jQuery('[id="ckoProductPrice"]').val()) +
                    productDiscountTotal;
            } else {
                subtotal = jQuery('[id="ckoProductPrice"]').val();
            }

            if (selectedShipping) {
                var tax = salesTax[selectedShipping];
                var discount = "-" + discounts[selectedShipping];
            }

            var displayItems = [];
            displayItems.push({label: "Subtotal", type: "SUBTOTAL", price: subtotal.toString()});        
            if (!isGrossPricing) {
                displayItems.push({label: "Tax", type: "TAX", price: tax || "0.00"});
            }

            var transaction = {
                displayItems: displayItems,
                currencyCode: jQuery('[id="ckoGooglePayCurrency"]').val(),
                totalPriceStatus: "FINAL",
                totalPrice: jQuery('[id="ckoProductPrice"]').val(),
                totalPriceLabel: "Total"
            };

            if (selectedShipping && parseFloat(discounts[selectedShipping]) > 0) {
                transaction.displayItems.push({
                    label: "Discounts",
                    type: "DISCOUNT",
                    price: discount || "0.00"
                });
            }

            return transaction;
        }

        // Google shows the result: only once the server has answered
        function onPaymentAuthorized(paymentData) {
            return new Promise(function (resolve) {

                function refuse(message) {
                    resolve({
                        transactionState: "ERROR",
                        error: {
                            intent: "PAYMENT_AUTHORIZATION",
                            message: message || $.trim(jQuery(".pdp-googlepay-error .alert").contents().last().text()) || "The payment could not be completed",
                            reason: "OTHER_ERROR"
                        }
                    });
                }

                var tokenObj = JSON.parse(paymentData.paymentMethodData.tokenizationData.token);
                var token = JSON.stringify({
                    signature: tokenObj.signature,
                    protocolVersion: tokenObj.protocolVersion,
                    signedMessage: tokenObj.signedMessage
                });

                $.ajax({
                    url: document.getElementById("ckoGooglePayExpressCheckout").value,
                    data: {
                        ckoGooglePayData: token,
                        shippingAddress: JSON.stringify(paymentData.shippingAddress),
                        shippingMethod: JSON.stringify(paymentData.shippingOptionData),
                        email: paymentData.email,
                        csrf_token: csrfToken
                    },
                    method: "POST",
                    success: function (e) {
                        if (e && e.redirectUrl) {
                            resolve({ transactionState: e.error ? "ERROR" : "SUCCESS" });
                            location.href = e.redirectUrl;
                        } else if (!e || e.error) {
                            refuse(e && e.errorMessage);
                        } else {
                            resolve({ transactionState: "SUCCESS" });
                            document.getElementsByClassName("page")[0].innerHTML = e;
                        }
                    },
                    error: function () {
                        refuse();
                    }
                });
            });
        }

        function onPaymentDataChanged(e) {

            return new Promise(function (resolve) {

                let shippingAddress = e.shippingAddress;
                let shippingOption = e.shippingOptionData;

                let response = {};

                var addressPayload = {
                    firstName: "",
                    lastName: "",
                    address1: "",
                    address2: "",
                    stateCode: shippingAddress.administrativeArea,
                    city: shippingAddress.locality,
                    postalCode: shippingAddress.postalCode,
                    countryCode: shippingAddress.countryCode,
                    phone: ""
                };

                var requestData = {
                    address: JSON.stringify(addressPayload),
                    csrf_token: csrfToken
                };

                $.ajax({
                    type: "POST",
                    async: false,
                    data: requestData,
                    url: document.getElementById("ckoGetShippingMethods").value,
                    success: function (e) {
                        shipCosts = e.shipCosts;
                        shipMethods = e.shipMethods;
                        salesTax = e.salesTax;
                        discounts = e.discounts;

                        var exists = false;
                        defaultShippingMethod = e.defaultShippingMethod;

                        if (defaultShippingMethod in shipCosts) {
                            exists = true;
                        }

                        if (!exists) {
                            defaultShippingMethod = Object.keys(shipCosts)[0];
                        }
                    },
                    error: function (e) {
                        console.log(e);
                    }
                });

                if (
                    e.callbackTrigger === "INITIALIZE" ||
                    e.callbackTrigger === "SHIPPING_ADDRESS"
                ) {

                    if (shippingAddress.administrativeArea === "NJ") {
                        response.error = {
                            reason: "SHIPPING_ADDRESS_UNSERVICEABLE",
                            message: "Cannot ship to the selected address",
                            intent: "SHIPPING_ADDRESS"
                        };
                    } else {
                        response.newShippingOptionParameters = {
                            defaultSelectedOptionId: defaultShippingMethod,
                            shippingOptions: shipMethods
                        };

                        let selected = response.newShippingOptionParameters.defaultSelectedOptionId;
                        response.newTransactionInfo = updateTransaction(selected);
                    }

                } else if (e.callbackTrigger === "SHIPPING_OPTION") {
                    response.newTransactionInfo = updateTransaction(shippingOption.id);
                }

                resolve(response);
            });
        }

        function updateTransaction(shippingId) {

            let transaction = buildTransactionInfo(shippingId);
            let shippingCost = shipCosts[shippingId];

            transaction.displayItems.push({
                type: "LINE_ITEM",
                label: "Shipping cost",
                price: shippingCost,
                status: "FINAL"
            });

            let total = 0;

            transaction.displayItems.forEach(function (item) {
                total += parseFloat(item.price);
            });

            transaction.totalPrice = total.toFixed(2).toString();

            return transaction;
        }

        paymentDataRequest.transactionInfo = buildTransactionInfo();
        paymentsClient = getClient();

        paymentsClient.loadPaymentData(paymentDataRequest)
            .then(function () {})
            .catch(function (e) {
                location.reload();
                console.log(e);
            });

    });

}

document.addEventListener(
    "DOMContentLoaded",
    function () {

        launchGooglePay();

        $(document).ready(function () {

            if (sessionStorage.getItem("reloading")) {

                sessionStorage.removeItem("reloading");

                if (new URL(location.href).searchParams.get("hasError")) {

                    jQuery(".pdp-googlepay-error").show("fast", function () {
                        setTimeout(function () {
                            jQuery(".pdp-googlepay-error").hide("fast");
                        }, 7000);
                    });

                }
            }

        });

    },
    false
);
