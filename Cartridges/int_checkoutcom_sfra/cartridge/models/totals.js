'use strict';

var base = module.superModule;

/**
 * Order totals. The commercial card surcharge of a Flow order is stored as a
 * shipping line item, so it is named next to the shipping cost, which every
 * totals template (order pages and emails, in every locale) already prints.
 * @param {dw.order.LineItemCtnr} lineItemContainer The basket or order
 * @constructor
 */
function TotalsModel(lineItemContainer) {
    base.call(this, lineItemContainer);

    var flowHelper = require('*/cartridge/scripts/helpers/flowHelper');
    var surcharge = flowHelper.getAppliedSurcharge(lineItemContainer);

    if (surcharge > 0) {
        var Money = require('dw/value/Money');
        var Resource = require('dw/web/Resource');
        var formatMoney = require('dw/util/StringUtils').formatMoney;
        var amount = new Money(surcharge, lineItemContainer.getCurrencyCode());

        this.surcharge = { value: surcharge, formatted: formatMoney(amount) };
        this.totalShippingCost = Resource.msgf(
            'cko.flow.surcharge.shipping',
            'cko',
            null,
            formatMoney(lineItemContainer.shippingTotalPrice.subtract(amount)),
            this.surcharge.formatted
        );
    }
}

TotalsModel.prototype = Object.create(base.prototype);

module.exports = TotalsModel;
