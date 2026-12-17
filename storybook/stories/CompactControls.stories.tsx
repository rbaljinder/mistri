import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Select } from '@mistriwork/ui/Select.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { Popover } from '@mistriwork/ui/Popover.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { DataTable } from '@mistriwork/ui/views.js';

export default { title: 'Compact Controls', parameters: { layout: 'padded' } } satisfies Meta;

function InvoiceSettings() {
  const [email, setEmail] = useState('invoices@');
  const [account, setAccount] = useState('monthly');
  const [help, setHelp] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <div lang="de" style={{ display: 'grid', gap: 'var(--space-4)', maxWidth: '19rem' }}>
      <TextField
        label="Rechnungsbenachrichtigungen"
        required
        type="email"
        value={email}
        onValueChange={setEmail}
        hint="Zum Beispiel rechnungsverwaltung@werkstatt-berlin.example"
        problem={email.endsWith('@') ? 'Bitte geben Sie eine vollständige Adresse ein.' : undefined}
      />
      <Select
        label="Versand"
        value={account}
        onValueChange={setAccount}
        options={[
          { value: 'monthly', label: 'Monatliche Zusammenfassung', detail: 'PDF' },
          { value: 'daily', label: 'Einzelabrechnungen', detail: 'E-Mail' },
        ]}
      />
      <Button block variant="primary" onClick={() => setOpen(true)}>
        Benachrichtigungseinstellungen überprüfen
      </Button>
      {open && (
        <Modal
          closeLabel="Schließen"
          onClose={() => {
            setOpen(false);
            setHelp(false);
          }}
        >
          <h2 lang="de">Benachrichtigungs&shy;einstellungen</h2>
          <p>{email}</p>
          <Popover ariaLabel="Versandhilfe" open={help} onOpenChange={setHelp} trigger={<Button>Versandhilfe</Button>}>
            <p>Nach dem Monatsende finden Sie die Abrechnung auch im Kundenportal.</p>
            <Button onClick={() => setHelp(false)}>Schließen</Button>
          </Popover>
        </Modal>
      )}
    </div>
  );
}

export const InvoiceNotifications: StoryObj = { render: () => <InvoiceSettings /> };

export const InvoicePages: StoryObj = {
  render: () => (
    <div lang="de" style={{ maxWidth: '19rem' }}>
      <DataTable
        ariaLabel="Rechnungen"
        paginated
        pageSize={2}
        columnConfigurable={false}
        columns={[
          { id: 'month', header: 'Monat' },
          { id: 'amount', header: 'Betrag', align: 'right' },
        ]}
        data={[
          { month: 'März', amount: '128,00 €' },
          { month: 'Februar', amount: '78,50 €' },
          { month: 'Januar', amount: '214,20 €' },
        ]}
        words={{
          prevButton: 'Vorherige Seite',
          nextButton: 'Nächste Seite',
          previousPage: 'Vorherige Seite',
          nextPage: 'Nächste Seite',
          range: (first, last, total) => `${first}–${last} von ${total} Rechnungen`,
          pageStatus: (page, pages) => `Seite ${page} von ${pages}`,
        }}
      />
    </div>
  ),
};
