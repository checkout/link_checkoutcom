'use strict';

var collections = require('*/cartridge/scripts/util/collections');
var flowConfig = require('*/cartridge/config/ckoFlowConfig');

var base = module.superModule;

/**
 * Product line items. The commercial card surcharge of a Flow order is a line
 * without a catalog product, for which SFRA gives no price: it is completed
 * here, so order pages and emails list it, and it is not counted as an item.
 * @param {dw.util.Collection<dw.order.ProductLineItem>} productLineItems The lines
 * @param {string} view The view of the lines (basket or order)
 * @constructor
 */
function ProductLineItems(productLineItems, view) {
    base.call(this, productLineItems, view);

    var self = this;

    if (!productLineItems) {
        return;
    }

    collections.forEach(productLineItems, function(line) {
        if (line.productID !== flowConfig.SURCHARGE_LINE_ITEM_ID) {
            return;
        }

        var formatMoney = require('dw/util/StringUtils').formatMoney;

        self.totalQuantity -= line.quantity.value;
        self.items.forEach(function(item) {
            if (item.UUID === line.UUID) {
                Object.assign(item, {
                    productType: 'standard',
                    priceTotal: { price: formatMoney(line.adjustedPrice) },
                    variationAttributes: [],
                    options: [],
                });
            }
        });
    });
}

ProductLineItems.prototype = Object.create(base.prototype);

// Statics used by other models (getTotalQuantity)
Object.keys(base).forEach(function(key) {
    ProductLineItems[key] = base[key];
});

module.exports = ProductLineItems;
