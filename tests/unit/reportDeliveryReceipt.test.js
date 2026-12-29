const { reportDeliveryReceipt } = require('../../src/services/reportDeliveryReceipt');

describe('SMTP report receipts', () => {
    it('records SMTP acceptance of every requested recipient', () => {
        expect(reportDeliveryReceipt({ accepted: ['A@example.test'], messageId: '<fixture>' }, [
            'a@example.test', 'A@example.test',
        ])).toEqual({
            status: 'accepted', messageId: '<fixture>', recipientCount: 1, acceptedCount: 1, rejectedCount: 0,
        });
    });

    it('distinguishes partial acceptance and avoids exposing recipient addresses in the receipt', () => {
        const result = reportDeliveryReceipt({
            accepted: ['a@example.test'], rejected: ['b@example.test'],
        }, ['a@example.test', 'b@example.test']);
        expect(result).toMatchObject({ status: 'partial', acceptedCount: 1, rejectedCount: 1, recipientCount: 2 });
        expect(JSON.stringify(result)).not.toContain('example.test');
    });

    it('does not treat missing receipts or unrelated recipients as accepted', () => {
        expect(reportDeliveryReceipt({}, ['a@example.test']).status).toBe('unconfirmed');
        expect(reportDeliveryReceipt({ accepted: ['other@example.test'] }, ['a@example.test']).status).toBe('unconfirmed');
    });
});
