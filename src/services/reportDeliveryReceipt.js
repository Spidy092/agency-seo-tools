function normalizeRecipients(recipients) {
    return [...new Set(recipients.map(value => value.trim().toLowerCase()))];
}

function reportDeliveryReceipt(result, recipients) {
    const expected = normalizeRecipients(recipients);
    const accepted = new Set(normalizeRecipients(result.accepted || []));
    const acceptedCount = expected.filter(address => accepted.has(address)).length;
    const rejected = new Set(normalizeRecipients(result.rejected || []));
    return {
        status: acceptedCount === expected.length && expected.length > 0
            ? 'accepted' : acceptedCount ? 'partial' : 'unconfirmed',
        messageId: result.messageId || null,
        recipientCount: expected.length,
        acceptedCount,
        rejectedCount: expected.filter(address => rejected.has(address) && !accepted.has(address)).length,
    };
}

module.exports = { normalizeRecipients, reportDeliveryReceipt };
