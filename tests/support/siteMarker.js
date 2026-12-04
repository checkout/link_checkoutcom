'use strict';

/**
 * The site marker functions of ckoHelper (site_id in the payment metadata),
 * for the ckoHelper fakes of the unit tests. The current site is 'SiteA'.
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
    /* eslint-enable no-param-reassign */

    return fake;
}

module.exports = { SITE_ID: SITE_ID, withSiteMarker: withSiteMarker };
