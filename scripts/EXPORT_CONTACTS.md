# Export WhatsApp Contacts

This project now includes two scripts to export your WhatsApp contact/chat list:

- CSV: `npm run export:contacts:csv`
- Excel (`.xlsx`): `npm run export:contacts:xlsx`

## What gets exported

- saved contacts from WhatsApp contact list
- contacts found only in chats (including unsaved numbers)
- group chats (marked with `is_group=yes`)

Each row includes:

- `wa_id`
- `number` (digits only; for LID-linked chats and many business accounts the script resolves the real phone via `getContactLidAndPhone`)
- `whatsapp_account_name` (profile name, verified business name, or data from `businessProfile` when available; 1:1 chats using `@lid` are also resolved)
- `is_group`
- `source`

## How to run

1. Install dependencies:

    `npm install`

2. Run one exporter:

    `npm run export:contacts:xlsx`

3. A browser opens for WhatsApp Web QR login (first run only).
4. Scan QR from your phone.
5. Output file is created in project root:
    - `whatsapp_contacts_export.csv` or
    - `whatsapp_contacts_export.xlsx`

## Notes

- Session is saved using LocalAuth, so you usually scan once.
- This uses unofficial WhatsApp Web automation. Use it carefully.
- On Linux systems with restricted Chromium sandboxing, this script
  automatically uses `--no-sandbox` and `--disable-setuid-sandbox`.
  To force sandbox mode, run with `WWEBJS_DISABLE_SANDBOX=0`.
