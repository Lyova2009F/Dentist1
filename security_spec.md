# Security Specification — Люмен Дент (Firestore Rules TDD)

## 1. Data Invariants
1. **PIN-Based Boss Workspace Access**: The clinic Boss authenticates via the clinic PIN (`1111`) without requiring a separate Google account sign-in on static hosting. Firestore enforces strict schema validation, length bounds, regex checks, and immutable fields on every write.
2. **Non-PII Slot Locking & Atomicity**: `/bookedSlots/{slotId}` contains zero PII (`doctorId`, `date`, `time`, `appointmentId`, `createdAt`) and can only be created atomically alongside a matching `/appointments/{appointmentId}` document via `existsAfter()`. Double-booking an existing `slotId` is blocked via `!exists()`.
3. **Strict Schema & No Shadow Fields**: Every `create` and `update` enforces exact `keys().hasAll(...) && keys().hasOnly(...)`, strict types, `.size()` bounds on all strings and lists (including optional `dateOverrides` map bounded to 90 dates on `/doctors`, and `mapEnabled`/`telegramEnabled` booleans on `/clinicDisplay`), and regex patterns on IDs, dates, times, and phone numbers.
4. **Immutable Audit Fields & Server Timestamps**: `createdAt` and `updatedAt` must equal `request.time` on create; `createdAt` is immutable on update.
5. **Email Spoofing Protection on Admin Collection**: `/admins/{adminId}` still requires `request.auth != null && request.auth.token.email_verified == true`.

## 2. Validation Tests
1. **Shadow Field Injection on Appointment Create**: Patient sends `{ ...validAppointment, isAdmin: true }` -> DENIED (`keys().hasOnly(...)`).
2. **Status Bypass on Appointment Create**: Patient sends `{ ...validAppointment, status: 'confirmed' }` -> DENIED (`incoming().status == 'new'`).
3. **Orphaned Appointment Without Slot Lock**: Patient creates `/appointments/apt_1` without creating `/bookedSlots/{slotId}` in the same atomic batch -> DENIED (`existsAfter(...)` fails).
4. **Orphaned Slot Lock Without Appointment**: Attacker creates `/bookedSlots/slot_1` without creating `/appointments/{appointmentId}` -> DENIED (`existsAfter(...)` fails).
5. **Double-Booking Overwrite**: Attacker tries to overwrite an existing `/bookedSlots/{slotId}` -> DENIED (`!exists(...)` fails).
6. **ID Poisoning (Denial of Wallet)**: Attacker passes a 500-char or `../` document ID to `/appointments/{id}` -> DENIED (`isValidId()` fails).
7. **Oversized String Payload**: Patient sends 2,000-char `requestDetails` or 500-char `firstName` -> DENIED (`.size() <= 600` / `<= 80`).
8. **Client Timestamp Spoofing**: Patient sends a custom past `createdAt` instead of `serverTimestamp()` -> DENIED (`incoming().createdAt == request.time`).
9. **Public Clinic Location & Display Read**: Visitor reads `/clinicSettings/location` (`lat`, `lng`, `address`) or `/clinicDisplay/settings` (`mapEnabled`, `telegramEnabled`) -> ALLOWED (strictly validated coordinate ranges `-90..90` / `-180..180` and boolean flags).
