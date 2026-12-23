'use strict';

/**
 * The site marker functions of ckoHelper (site_id in the payment metadata),
 * and the signed return URLs, for the ckoHelper fakes of the unit tests. The
 * current site is 'SiteA'.
 */
var SITE_ID = 'SiteA';

/**
 * Add the site marker functions to a ckoHelper fake.
 * @param {Object} fake The ckoHelper fake
 * @returns {Object} The same fake
 */
function withSiteMarker(fake) {
    /* eslint-disable no-param-reassign */
    fake.getSiteId = function() { return SITE_ID; };
    fake.isOwnSitePayment = function(payment) {
        var metadata = payment && typeof payment === 'object' ? payment.metadata : null;

        return !metadata || !metadata.site_id || String(metadata.site_id) === SITE_ID;
    };
    fake.isMarkedForSite = function(payment) {
        var metadata = payment && typeof payment === 'object' ? payment.metadata : null;

        return !!metadata && String(metadata.site_id) === SITE_ID;
    };
    // Return URLs: the token of an order is 'rt-' + its number
    fake.getReturnToken = function(orderNo) { return orderNo ? 'rt-' + orderNo : ''; };
    fake.isReturnToken = function(orderNo, token) { return !!orderNo && token === 'rt-' + orderNo; };
    fake.getReturnUrl = function(route, orderNo) { return 'https://shop.example/' + route + '?ref=' + orderNo + '&rt=rt-' + orderNo; };
    // A context return URL (Tabby): 'ctx-1' stands for the order in fake.contextOrderNo
    fake.getContextReturnOrder = function(token) { return token === 'ctx-1' && fake.contextOrderNo ? fake.contextOrderNo : null; };
    fake.isGatewayId = function(value) { return typeof value === 'string' && /^(pay|sid|ps)_[A-Za-z0-9]{20,40}$/.test(value); };
    /* eslint-enable no-param-reassign */

    return fake;
}

module.exports = { SITE_ID: SITE_ID, withSiteMarker: withSiteMarker };
