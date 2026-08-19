# Amedzofe Tourism Ticketing Platform

A full-stack ticketing and operations prototype for tourism attractions. The system supports multi-property ticket sales, visitor categories, activity pricing, reservations, QR tickets, ticket redemption, staff roles, retail inventory, payment reconciliation, reporting, and MTN Mobile Money sandbox integration.

## Why This Project Matters

Tourism operators often manage admissions, add-on activities, cash drawers, mobile payments, inventory, and staff permissions across disconnected tools. This project models those workflows in one PostgreSQL-backed application with an Express API and lightweight cashier/admin interfaces.

## Features

- Multi-property catalog and pricing configuration
- Cashier and administrator interfaces
- Visitor, activity, bundle, and retail order workflows
- Capacity-aware activity slots
- QR ticket generation and signed-ticket verification
- Staff authentication and role-based permissions
- Cash, card, and MTN MoMo payment workflows
- Shift management and end-of-day reconciliation
- Inventory adjustments and operational reports
- CSV/PDF export services

## Technology

- Node.js and Express
- PostgreSQL
- Plain HTML, CSS, and JavaScript frontends
- PDFKit and QRCode
- RSA ticket signing
- MTN MoMo sandbox API

## Architecture

```mermaid
flowchart TD
    UI[Cashier and admin UIs] --> API[Express API]
    API --> AUTH[Authentication and permissions]
    API --> SVC[Domain services]
    SVC --> DB[(PostgreSQL)]
    SVC --> PAY[Payment provider]
    SVC --> QR[Signed QR tickets]
```

## Local Setup

Requirements: Node.js 20+ and PostgreSQL 15+.

```bash
npm install
cp .env.example .env
npm run generate-keys
npm run migrate
npm start
```

Open `http://localhost:3000`. Create the first administrator with:

```bash
node scripts/createStaffAccount.js admin '<strong-password>' 'Demo Admin' ADMIN CANOPY_WALKWAY
```

## Configuration

Populate `.env` with a local PostgreSQL URL and generated signing-key paths. MoMo fields may remain blank unless testing the sandbox integration. Never commit `.env`, private keys, production credentials, transaction data, or database exports.

## API Areas

The route modules under `src/routes` cover authentication, staff, permissions, catalog, shifts, orders, payments, redemption, rates, retail, bundles, reconciliation, and reporting. Business rules are separated into `src/services`, while versioned SQL files define and seed the data model.

## Security Notes

- SQL queries use parameterized values.
- Passwords are derived with `crypto.scrypt` and per-user salts.
- Staff sessions use cryptographically random tokens stored as hashes.
- Ticket payloads are signed with an asymmetric key pair.
- Device and role middleware protect privileged operations.

This is a portfolio prototype. A production deployment would also require HTTPS termination, CSRF protections where applicable, rate limiting, centralized secrets management, monitoring, backups, security testing, and payment-provider certification.

## License

MIT — see [LICENSE](LICENSE).
