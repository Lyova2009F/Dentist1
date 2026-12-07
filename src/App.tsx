import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { INITIAL_DOCTORS, SYMPTOM_PRESETS, TEETH_ZONES } from './data/clinicData';
import {
  clearAllFirestoreData,
  createAppointmentInFirestore,
  deleteClinicLocationFromFirestore,
  deleteFirestoreAppointment,
  getClinicDisplaySettingsOnce,
  isSlotBookedInFirestore,
  saveClinicDisplaySettingsToFirestore,
  saveClinicLocationToFirestore,
  saveDoctorToFirestore,
  subscribeBossAppointments,
  subscribePublicBookedSlots,
  subscribePublicClinicDisplay,
  subscribePublicClinicLocation,
  subscribePublicDoctors,
  updateFirestoreAppointmentStatus,
  updateFirestoreAppointmentTelegram,
} from './lib/firebase';
import type {
  Appointment,
  AppointmentStatus,
  BookedSlot,
  BookingFormInput,
  ClinicLocation,
  DayKey,
  Doctor,
  SymptomPreset,
  ToothZone,
} from './types/clinic';
import {
  buildCombinedDentalRequest,
  detectSecretTripleTap,
  findFirstAvailableDateForDoctor,
  formatTelegramNotification,
  getAnyDoctorSlotsForDate,
  getDoctorSlotsForDate,
  getUpcomingDays,
  makeSlotId,
} from './utils/bookingLogic';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ScrollReactiveBackground } from './components/ScrollReactiveBackground';
import { Navbar } from './components/Navbar';
import { HeroSection } from './components/HeroSection';
import { DentalArchMap } from './components/DentalArchMap';
import { ServicesSection } from './components/ServicesSection';
import { BookingSection, type DoctorChoiceMode } from './components/BookingSection';
import { ClinicLocationSection } from './components/ClinicLocationSection';
import { BossPinModal } from './components/BossPinModal';
import { BossDashboard } from './components/BossDashboard';

const TELEGRAM_WORKER_URL = (
  import.meta.env.VITE_TELEGRAM_WORKER_URL ||
  'https://lumen-dent-telegram.l-zoroglyan.workers.dev'
).trim();

function ClinicAppContent() {
  const days = useMemo(() => getUpcomingDays(new Date(), 14), []);

  const [doctors, setDoctors] = useState<Doctor[]>(INITIAL_DOCTORS);
  const [serverBookedSlots, setServerBookedSlots] = useState<BookedSlot[]>([]);
  const [firestoreBookedSlots, setFirestoreBookedSlots] = useState<BookedSlot[]>([]);
  const [serverAvailable, setServerAvailable] = useState<boolean>(false);
  const serverAvailableRef = useRef<boolean>(false);
  const [clinicLocation, setClinicLocation] = useState<ClinicLocation | null>(null);
  const [publicStateLoaded, setPublicStateLoaded] = useState<boolean>(false);
  const [mapEnabled, setMapEnabled] = useState<boolean>(true);
  const [telegramEnabled, setTelegramEnabled] = useState<boolean>(true);

  // Multi-select dental map & presets + form state
  const [selectedTeethFdi, setSelectedTeethFdi] = useState<string[]>([]);
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [doctorChoiceMode, setDoctorChoiceMode] = useState<DoctorChoiceMode>('prompt');
  const [selectedDoctorId, setSelectedDoctorId] = useState<string>(INITIAL_DOCTORS[0].id);
  const [selectedDate, setSelectedDate] = useState<string>(days[0]?.dateStr || '');
  const [selectedTime, setSelectedTime] = useState<string>('');
  const [firstName, setFirstName] = useState<string>('');
  const [lastName, setLastName] = useState<string>('');
  const [phone, setPhone] = useState<string>('');
  const [requestDetails, setRequestDetails] = useState<string>('');
  const [toothZone, setToothZone] = useState<string>('');
  const [confirmedAppointment, setConfirmedAppointment] = useState<Appointment | null>(null);
  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState<boolean>(false);

  // Secret Boss mode state (3 clicks on clinic title + PIN 1111)
  const tapTimestampsRef = useRef<number[]>([]);
  const [pinModalOpen, setPinModalOpen] = useState<boolean>(false);
  const [bossUnlocked, setBossUnlocked] = useState<boolean>(false);
  const [bossAppointments, setBossAppointments] = useState<Appointment[]>([]);
  const [telegramConfigured, setTelegramConfigured] = useState<boolean>(false);

  // Listen for Case A Google Maps Platform quota events globally
  useEffect(() => {
    const onQuotaExceeded = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  // Express server store is authoritative when online (prevents stale Firestore ghost slots after PIN-only cancellations)
  const mergedBookedSlots = useMemo(() => {
    if (serverAvailable) {
      return serverBookedSlots;
    }
    return firestoreBookedSlots;
  }, [serverAvailable, serverBookedSlots, firestoreBookedSlots]);

  // Fetch public schedule, occupied slots & custom clinic location from Express server
  const fetchPublicState = useCallback(async () => {
    try {
      const res = await fetch('/api/public/state');
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) return;
      const data = await res.json();
      serverAvailableRef.current = true;
      setServerAvailable(true);
      if (Array.isArray(data.bookedSlots)) {
        setServerBookedSlots(data.bookedSlots);
      }
      if (data.clinicLocation !== undefined) {
        setClinicLocation(data.clinicLocation || null);
      }
      if (typeof data.mapEnabled === 'boolean') {
        setMapEnabled(data.mapEnabled);
      }
      if (typeof data.telegramEnabled === 'boolean') {
        setTelegramEnabled(data.telegramEnabled);
      }
      if (data.doctorSchedules && typeof data.doctorSchedules === 'object') {
        setDoctors((prev) =>
          prev.map((doc) => {
            const override = data.doctorSchedules[doc.id];
            if (!override) return doc;
            return {
              ...doc,
              availableDays: Array.isArray(override.availableDays)
                ? override.availableDays
                : doc.availableDays,
              timeSlots: Array.isArray(override.timeSlots)
                ? override.timeSlots
                : doc.timeSlots,
              dateOverrides:
                override.dateOverrides && typeof override.dateOverrides === 'object'
                  ? override.dateOverrides
                  : doc.dateOverrides || {},
            };
          })
        );
      }
    } catch {
      // Silent fallback to initial doctors & Firestore listeners
    } finally {
      setPublicStateLoaded(true);
    }
  }, []);

  // Fetch Boss dashboard data using PIN 1111
  const fetchBossDashboard = useCallback(async () => {
    try {
      const res = await fetch('/api/boss/dashboard', {
        headers: { 'x-boss-pin': '1111' },
      });
      if (!res.ok) return;
      const data = await res.json();
      serverAvailableRef.current = true;
      setServerAvailable(true);
      if (Array.isArray(data.appointments)) {
        setBossAppointments(data.appointments);
      }
      if (Array.isArray(data.bookedSlots)) {
        setServerBookedSlots(data.bookedSlots);
      }
      if (data.clinicLocation !== undefined) {
        setClinicLocation(data.clinicLocation || null);
      }
      if (typeof data.mapEnabled === 'boolean') {
        setMapEnabled(data.mapEnabled);
      }
      if (typeof data.telegramEnabled === 'boolean') {
        setTelegramEnabled(data.telegramEnabled);
      }
      setTelegramConfigured(Boolean(data.telegramConfigured));
    } catch {
      // Ignore network hiccup
    }
  }, []);

  useEffect(() => {
    fetchPublicState();
  }, [fetchPublicState]);

  // Subscribe to public Firestore collections (used for static hosting and real-time display sync)
  useEffect(() => {
    const unsubDoctors = subscribePublicDoctors((fsDoctors) => {
      if (!serverAvailableRef.current && fsDoctors.length > 0) {
        setDoctors(fsDoctors);
      }
    });
    const unsubSlots = subscribePublicBookedSlots((slots) => {
      setFirestoreBookedSlots(slots);
    });
    const unsubLocation = subscribePublicClinicLocation((fsLoc) => {
      if (!serverAvailableRef.current) {
        setClinicLocation(fsLoc);
      }
    });
    const unsubDisplay = subscribePublicClinicDisplay((settings) => {
      setMapEnabled(settings.mapEnabled);
      setTelegramEnabled(settings.telegramEnabled);
    });

    return () => {
      unsubDoctors();
      unsubSlots();
      unsubLocation();
      unsubDisplay();
    };
  }, []);

  // Ensure a valid available date & time is selected when doctor, mode, or booked slots change
  useEffect(() => {
    if (doctorChoiceMode === 'any') {
      const currentAny = getAnyDoctorSlotsForDate(
        doctors,
        selectedDate,
        mergedBookedSlots,
        selectedDoctorId
      );
      let targetDate = selectedDate;
      if (!currentAny.isWorkingDay) {
        const firstDay = days.find(
          (d) =>
            getAnyDoctorSlotsForDate(
              doctors,
              d.dateStr,
              mergedBookedSlots,
              selectedDoctorId
            ).isWorkingDay
        );
        if (firstDay) {
          targetDate = firstDay.dateStr;
          if (targetDate !== selectedDate) {
            setSelectedDate(targetDate);
          }
        }
      }

      const slotsAny = getAnyDoctorSlotsForDate(
        doctors,
        targetDate,
        mergedBookedSlots,
        selectedDoctorId
      );
      const matchedSlot = slotsAny.slots.find((s) => s.time === selectedTime && s.available);
      if (!matchedSlot) {
        const firstFree = slotsAny.slots.find((s) => s.available);
        setSelectedTime(firstFree ? firstFree.time : '');
        if (firstFree && firstFree.doctorId !== selectedDoctorId) {
          setSelectedDoctorId(firstFree.doctorId);
        }
      } else if (matchedSlot.doctorId !== selectedDoctorId) {
        setSelectedDoctorId(matchedSlot.doctorId);
      }
      return;
    }

    const activeDoc = doctors.find((d) => d.id === selectedDoctorId) || doctors[0];
    if (!activeDoc) return;

    const currentDayCheck = getDoctorSlotsForDate(activeDoc, selectedDate, mergedBookedSlots);
    let targetDate = selectedDate;
    if (!currentDayCheck.isWorkingDay) {
      targetDate = findFirstAvailableDateForDoctor(activeDoc, days, mergedBookedSlots);
      if (targetDate && targetDate !== selectedDate) {
        setSelectedDate(targetDate);
      }
    }

    const slotsCheck = getDoctorSlotsForDate(activeDoc, targetDate, mergedBookedSlots);
    const stillFree = slotsCheck.slots.some((s) => s.time === selectedTime && s.available);
    if (!stillFree) {
      const firstFree = slotsCheck.slots.find((s) => s.available);
      setSelectedTime(firstFree ? firstFree.time : '');
    }
  }, [
    doctors,
    doctorChoiceMode,
    selectedDoctorId,
    selectedDate,
    selectedTime,
    mergedBookedSlots,
    days,
  ]);

  // Load Boss appointments when unlocked
  useEffect(() => {
    if (!bossUnlocked) return;
    fetchBossDashboard();
  }, [bossUnlocked, fetchBossDashboard]);

  // Load Boss appointments from Firestore whenever Boss workspace is unlocked (no Google login needed)
  useEffect(() => {
    if (!bossUnlocked) return;
    const unsub = subscribeBossAppointments(
      (fsAppointments) => {
        if (!serverAvailableRef.current) {
          setBossAppointments(fsAppointments);
          return;
        }
        if (fsAppointments.length > 0) {
          setBossAppointments((prev) => {
            const byId = new Map<string, Appointment>();
            for (const a of prev) byId.set(a.id, a);
            for (const a of fsAppointments) byId.set(a.id, a);
            return Array.from(byId.values()).sort((a, b) =>
              b.createdAtIso.localeCompare(a.createdAtIso)
            );
          });
        }
      },
      (err) => {
        console.warn('Firestore Boss appointments warning:', err.message);
      }
    );
    return () => unsub();
  }, [bossUnlocked]);

  function handleBrandTap() {
    const res = detectSecretTripleTap(tapTimestampsRef.current, Date.now(), 2500);
    tapTimestampsRef.current = res.nextTaps;
    if (res.triggered) {
      setPinModalOpen(true);
    }
  }

  function scrollToElement(id: string) {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function syncDentalSelections(nextTeethFdi: string[], nextPresetIds: string[]) {
    const teethObjs = TEETH_ZONES.filter((t) => nextTeethFdi.includes(t.fdi));
    const presetObjs = SYMPTOM_PRESETS.filter((p) => nextPresetIds.includes(p.id));

    if (teethObjs.length === 0 && presetObjs.length === 0) {
      setToothZone('');
      setRequestDetails('');
    } else {
      const combined = buildCombinedDentalRequest(teethObjs, presetObjs);
      setToothZone(combined.toothZone);
      setRequestDetails(combined.requestDetails);
      if (combined.recommendedDoctorId) {
        setSelectedDoctorId(combined.recommendedDoctorId);
      }
    }
    setConfirmedAppointment(null);
  }

  function handleToggleTooth(tooth: ToothZone) {
    const exists = selectedTeethFdi.includes(tooth.fdi);
    const nextTeeth = exists
      ? selectedTeethFdi.filter((fdi) => fdi !== tooth.fdi)
      : [...selectedTeethFdi, tooth.fdi];
    setSelectedTeethFdi(nextTeeth);
    syncDentalSelections(nextTeeth, selectedPresetIds);
  }

  function handleTogglePreset(preset: SymptomPreset) {
    const exists = selectedPresetIds.includes(preset.id);
    const nextPresets = exists
      ? selectedPresetIds.filter((id) => id !== preset.id)
      : [...selectedPresetIds, preset.id];
    setSelectedPresetIds(nextPresets);
    syncDentalSelections(selectedTeethFdi, nextPresets);
  }

  function handleClearDentalSelection() {
    setSelectedTeethFdi([]);
    setSelectedPresetIds([]);
    setToothZone('');
    setRequestDetails('');
    setConfirmedAppointment(null);
  }

  function handleProceedFromMap(doctorId: string) {
    setSelectedDoctorId(doctorId);
    scrollToElement('booking');
  }

  function handleSelectServiceFromCompactStrip(preset: SymptomPreset) {
    const nextPresets = selectedPresetIds.includes(preset.id)
      ? selectedPresetIds
      : [...selectedPresetIds, preset.id];
    setSelectedPresetIds(nextPresets);
    syncDentalSelections(selectedTeethFdi, nextPresets);
    scrollToElement('booking');
  }

  async function handleSubmitBooking(
    input: BookingFormInput
  ): Promise<{ ok: boolean; appointment?: Appointment; error?: string }> {
    const doctor = doctors.find((d) => d.id === input.doctorId) || doctors[0];
    const appointmentId = `apt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const slotId = makeSlotId(doctor.id, input.date, input.time);

    const previewTextFallback = formatTelegramNotification({
      firstName: input.firstName,
      lastName: input.lastName,
      phone: input.phone,
      doctorName: doctor.name,
      date: input.date,
      time: input.time,
      toothZone: input.toothZone,
      requestDetails: input.requestDetails,
    });

    let serverAppointment: Appointment | null = null;
    let serverTelegramSent = false;
    let serverPreview = previewTextFallback;

    try {
      const response = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: appointmentId,
          firstName: input.firstName.trim(),
          lastName: input.lastName.trim(),
          phone: input.phone.trim(),
          requestDetails: input.requestDetails.trim(),
          toothZone: input.toothZone.trim(),
          doctorId: doctor.id,
          doctorName: doctor.name,
          date: input.date,
          time: input.time,
        }),
      });

      const contentType = response.headers.get('content-type') || '';
      const parsed = contentType.includes('application/json')
        ? ((await response.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            appointment?: Appointment;
            telegramSent?: boolean;
            telegramPreview?: string;
          } | null)
        : null;

      if (response.status === 400 || response.status === 409) {
        return { ok: false, error: parsed?.error || 'Не удалось оформить запись' };
      }

      if (response.ok && parsed?.appointment) {
        serverAppointment = parsed.appointment;
        serverTelegramSent = Boolean(parsed.telegramSent);
        if (parsed.telegramPreview) {
          serverPreview = parsed.telegramPreview;
        }
      }
    } catch {
      // Network error or static HTML build without Express API — fall back to Firestore below
    }

    if (serverAppointment) {
      await createAppointmentInFirestore({
        appointmentId,
        slotId,
        firstName: input.firstName.trim(),
        lastName: input.lastName.trim(),
        phone: input.phone.trim(),
        requestDetails: input.requestDetails.trim(),
        toothZone: input.toothZone.trim(),
        doctorId: doctor.id,
        doctorName: doctor.name,
        date: input.date,
        time: input.time,
        telegramSent: serverTelegramSent,
        telegramPreview: serverPreview,
      });

      await fetchPublicState();
      setConfirmedAppointment(serverAppointment);
      return { ok: true, appointment: serverAppointment };
    }

    // Fallback: verify slot in Firestore, send Telegram via Cloudflare Worker (only if enabled), then persist atomically to Firestore
    const slotAlreadyBooked = await isSlotBookedInFirestore(slotId);
    if (slotAlreadyBooked) {
      return {
        ok: false,
        error: 'Это время только что заняли. Выберите другое окно.',
      };
    }

    const latestDisplay = await getClinicDisplaySettingsOnce();
    const shouldSendTelegram = latestDisplay ? latestDisplay.telegramEnabled : telegramEnabled;

    let workerTelegramSent = false;
    if (shouldSendTelegram && TELEGRAM_WORKER_URL) {
      try {
        const workerRes = await fetch(TELEGRAM_WORKER_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            id: appointmentId,
            firstName: input.firstName.trim(),
            lastName: input.lastName.trim(),
            phone: input.phone.trim(),
            requestDetails: input.requestDetails.trim(),
            toothZone: input.toothZone.trim(),
            doctorId: doctor.id,
            doctorName: doctor.name,
            date: input.date,
            time: input.time,
          }),
        });
        if (workerRes.ok) {
          const workerData = (await workerRes.json().catch(() => null)) as {
            telegramSent?: boolean;
          } | null;
          workerTelegramSent = Boolean(workerData?.telegramSent);
        }
      } catch {
        // Appointment will still be persisted to Firestore
      }
    }

    try {
      await createAppointmentInFirestore(
        {
          appointmentId,
          slotId,
          firstName: input.firstName.trim(),
          lastName: input.lastName.trim(),
          phone: input.phone.trim(),
          requestDetails: input.requestDetails.trim(),
          toothZone: input.toothZone.trim(),
          doctorId: doctor.id,
          doctorName: doctor.name,
          date: input.date,
          time: input.time,
          telegramSent: workerTelegramSent,
          telegramPreview: previewTextFallback,
        },
        { throwOnError: true }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('PERMISSION_DENIED') || msg.includes('already exists')) {
        return {
          ok: false,
          error: 'Это время уже занято или не удалось подтвердить окно. Выберите другое время.',
        };
      }
      return {
        ok: false,
        error: 'Не удалось связаться с сервером и базой данных. Проверьте интернет и попробуйте ещё раз.',
      };
    }

    const nowIso = new Date().toISOString();
    const fallbackAppointment: Appointment = {
      id: appointmentId,
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      phone: input.phone.trim(),
      requestDetails: input.requestDetails.trim(),
      toothZone: input.toothZone.trim(),
      doctorId: doctor.id,
      doctorName: doctor.name,
      date: input.date,
      time: input.time,
      slotId,
      status: 'new',
      telegramSent: workerTelegramSent,
      telegramPreview: previewTextFallback,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    setFirestoreBookedSlots((prev) => [
      ...prev.filter((s) => s.slotId !== slotId),
      {
        slotId,
        doctorId: doctor.id,
        date: input.date,
        time: input.time,
        appointmentId,
      },
    ]);
    setConfirmedAppointment(fallbackAppointment);
    return { ok: true, appointment: fallbackAppointment };
  }

  async function handleBossUpdateStatus(id: string, status: AppointmentStatus) {
    if (serverAvailableRef.current) {
      const res = await fetch(`/api/boss/appointments/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-boss-pin': '1111',
        },
        body: JSON.stringify({ status }),
      });
      if (!res.ok && res.status !== 404) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось обновить статус заявки');
      }
      try {
        await updateFirestoreAppointmentStatus(id, status);
      } catch (err) {
        if (res.status === 404) throw err;
      }
      await fetchBossDashboard();
      await fetchPublicState();
      return;
    }

    await updateFirestoreAppointmentStatus(id, status);
  }

  async function handleBossDeleteAppointment(id: string, slotId: string) {
    if (serverAvailableRef.current) {
      const res = await fetch(`/api/boss/appointments/${id}`, {
        method: 'DELETE',
        headers: { 'x-boss-pin': '1111' },
      });
      if (!res.ok && res.status !== 404) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось удалить запись');
      }
      try {
        await deleteFirestoreAppointment(id, slotId);
      } catch (err) {
        if (res.status === 404) throw err;
      }
      await fetchBossDashboard();
      await fetchPublicState();
      return;
    }

    await deleteFirestoreAppointment(id, slotId);
  }

  async function handleBossClearAll() {
    if (serverAvailableRef.current) {
      const res = await fetch('/api/boss/appointments', {
        method: 'DELETE',
        headers: { 'x-boss-pin': '1111' },
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось очистить заявки');
      }
      try {
        await clearAllFirestoreData();
      } catch {
        // Ignore if Firestore is empty/offline
      }
      setFirestoreBookedSlots([]);
      setServerBookedSlots([]);
      setBossAppointments([]);
      setConfirmedAppointment(null);
      await fetchBossDashboard();
      await fetchPublicState();
      return;
    }

    await clearAllFirestoreData();
    setFirestoreBookedSlots([]);
    setBossAppointments([]);
    setConfirmedAppointment(null);
  }

  async function handleBossRetryTelegram(id: string) {
    if (serverAvailableRef.current) {
      const res = await fetch(`/api/boss/appointments/${id}/telegram`, {
        method: 'POST',
        headers: { 'x-boss-pin': '1111' },
      });
      if (res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        await fetchBossDashboard();
        if (!res.ok) {
          throw new Error(data.error || 'Не удалось отправить сообщение в Telegram');
        }
        if (data.telegramSent === false) {
          throw new Error(data.telegramError || 'Telegram вернул ошибку при отправке');
        }
        try {
          await updateFirestoreAppointmentTelegram(
            id,
            true,
            data.appointment?.telegramPreview || ''
          );
        } catch {
          // Ignore sync error
        }
        return;
      }
    }

    const apt = bossAppointments.find((a) => a.id === id);
    if (!apt) {
      throw new Error('Заявка не найдена');
    }
    if (!TELEGRAM_WORKER_URL) {
      throw new Error('Cloudflare Worker не настроен');
    }

    const workerRes = await fetch(TELEGRAM_WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        id: apt.id,
        firstName: apt.firstName,
        lastName: apt.lastName,
        phone: apt.phone,
        requestDetails: apt.requestDetails,
        toothZone: apt.toothZone,
        doctorId: apt.doctorId,
        doctorName: apt.doctorName,
        date: apt.date,
        time: apt.time,
      }),
    });
    const workerData = (await workerRes.json().catch(() => ({}))) as {
      telegramSent?: boolean;
      error?: string;
    };
    if (!workerRes.ok || !workerData.telegramSent) {
      throw new Error(workerData.error || 'Cloudflare Worker вернул ошибку при отправке');
    }

    await updateFirestoreAppointmentTelegram(id, true, apt.telegramPreview);
  }

  async function handleBossSaveSchedule(
    doctorId: string,
    availableDays: DayKey[],
    timeSlots: string[],
    dateOverrides?: Record<string, string[]>
  ) {
    if (serverAvailableRef.current) {
      const res = await fetch(`/api/boss/doctors/${doctorId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-boss-pin': '1111',
        },
        body: JSON.stringify({
          availableDays,
          timeSlots,
          dateOverrides: dateOverrides || {},
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось сохранить расписание врача');
      }
    }

    const updatedDoctors = doctors.map((d) =>
      d.id === doctorId
        ? {
            ...d,
            availableDays,
            timeSlots,
            dateOverrides: dateOverrides !== undefined ? dateOverrides : d.dateOverrides,
          }
        : d
    );
    setDoctors(updatedDoctors);

    const target = updatedDoctors.find((d) => d.id === doctorId);
    if (target) {
      try {
        await saveDoctorToFirestore(target);
      } catch (err) {
        if (!serverAvailableRef.current) throw err;
      }
    }
    if (serverAvailableRef.current) {
      await fetchPublicState();
    }
  }

  async function handleBossSaveLocation(loc: ClinicLocation) {
    if (serverAvailableRef.current) {
      const res = await fetch('/api/boss/location', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-boss-pin': '1111',
        },
        body: JSON.stringify(loc),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Не удалось сохранить местоположение клиники');
      }
      setClinicLocation(data.clinicLocation || loc);
    } else {
      setClinicLocation(loc);
    }

    try {
      await saveClinicLocationToFirestore(loc);
    } catch (err) {
      if (!serverAvailableRef.current) throw err;
    }
    if (serverAvailableRef.current) {
      await fetchPublicState();
      await fetchBossDashboard();
    }
  }

  async function handleBossResetLocation() {
    if (serverAvailableRef.current) {
      const res = await fetch('/api/boss/location', {
        method: 'DELETE',
        headers: { 'x-boss-pin': '1111' },
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось сбросить местоположение');
      }
    }
    setClinicLocation(null);

    try {
      await deleteClinicLocationFromFirestore();
    } catch (err) {
      if (!serverAvailableRef.current) throw err;
    }
    if (serverAvailableRef.current) {
      await fetchPublicState();
      await fetchBossDashboard();
    }
  }

  async function handleBossToggleMapEnabled(nextEnabled: boolean) {
    if (serverAvailableRef.current) {
      const res = await fetch('/api/boss/map-visibility', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-boss-pin': '1111',
        },
        body: JSON.stringify({ mapEnabled: nextEnabled }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось обновить отображение карты');
      }
    }
    setMapEnabled(nextEnabled);

    try {
      await saveClinicDisplaySettingsToFirestore({
        mapEnabled: nextEnabled,
        telegramEnabled,
      });
    } catch (err) {
      if (!serverAvailableRef.current) throw err;
    }
    if (serverAvailableRef.current) {
      await fetchPublicState();
      await fetchBossDashboard();
    }
  }

  async function handleBossToggleTelegramEnabled(nextEnabled: boolean) {
    if (serverAvailableRef.current) {
      const res = await fetch('/api/boss/telegram-settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-boss-pin': '1111',
        },
        body: JSON.stringify({ telegramEnabled: nextEnabled }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Не удалось обновить настройки Telegram');
      }
    }
    setTelegramEnabled(nextEnabled);

    try {
      await saveClinicDisplaySettingsToFirestore({
        mapEnabled,
        telegramEnabled: nextEnabled,
      });
    } catch (err) {
      if (!serverAvailableRef.current) throw err;
    }
    if (serverAvailableRef.current) {
      await fetchPublicState();
      await fetchBossDashboard();
    }
  }

  if (bossUnlocked) {
    return (
      <BossDashboard
        appointments={bossAppointments}
        doctors={doctors}
        bookedSlots={mergedBookedSlots}
        clinicLocation={clinicLocation}
        mapEnabled={mapEnabled}
        telegramEnabled={telegramEnabled}
        telegramConfigured={telegramConfigured || Boolean(TELEGRAM_WORKER_URL)}
        onExit={() => setBossUnlocked(false)}
        onUpdateStatus={handleBossUpdateStatus}
        onDeleteAppointment={handleBossDeleteAppointment}
        onClearAll={handleBossClearAll}
        onRetryTelegram={handleBossRetryTelegram}
        onSaveDoctorSchedule={handleBossSaveSchedule}
        onToggleMapEnabled={handleBossToggleMapEnabled}
        onToggleTelegramEnabled={handleBossToggleTelegramEnabled}
        onSaveLocation={handleBossSaveLocation}
        onResetLocation={handleBossResetLocation}
        onRefresh={fetchBossDashboard}
      />
    );
  }

  return (
    <div className="relative min-h-screen flex flex-col text-slate-900">
      <ScrollReactiveBackground />

      {/* Case A: Mandatory Google Maps Platform Demo Key Quota Banner (dismissible) */}
      {mapsQuotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm sticky top-0 z-50 shadow-sm flex items-center justify-center gap-3">
          <span className="text-center">
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
          <button
            type="button"
            onClick={() => setMapsQuotaExceeded(false)}
            aria-label="Скрыть уведомление"
            className="px-2 py-0.5 text-xs font-semibold text-amber-900 hover:bg-amber-200/70 rounded border border-amber-300 shrink-0"
          >
            ✕
          </button>
        </div>
      )}

      <Navbar
        mapEnabled={mapEnabled}
        bookingAnchorHref={doctorChoiceMode === 'prompt' ? '#booking' : '#booking-form'}
        onBrandTap={handleBrandTap}
        onBookClick={() => scrollToElement('booking')}
      />

      <main className="relative z-10 flex-1">
        <HeroSection
          mapEnabled={mapEnabled}
          telegramEnabled={telegramEnabled}
          onBookClick={() => scrollToElement('booking')}
          onMapClick={() => scrollToElement('dental-map')}
          onLocationClick={() => scrollToElement('clinic-map')}
        />

        <DentalArchMap
          doctors={doctors}
          selectedTeethFdi={selectedTeethFdi}
          selectedPresetIds={selectedPresetIds}
          onToggleTooth={handleToggleTooth}
          onTogglePreset={handleTogglePreset}
          onClearSelection={handleClearDentalSelection}
          onProceedToBooking={handleProceedFromMap}
        />

        <ServicesSection onSelectService={handleSelectServiceFromCompactStrip} />

        <BookingSection
          doctors={doctors}
          days={days}
          bookedSlots={mergedBookedSlots}
          telegramEnabled={telegramEnabled}
          doctorChoiceMode={doctorChoiceMode}
          onChangeDoctorChoiceMode={setDoctorChoiceMode}
          selectedDoctorId={selectedDoctorId}
          selectedDate={selectedDate}
          selectedTime={selectedTime}
          firstName={firstName}
          lastName={lastName}
          phone={phone}
          requestDetails={requestDetails}
          toothZone={toothZone}
          onSelectDoctor={(id) => {
            setSelectedDoctorId(id);
            setConfirmedAppointment(null);
          }}
          onSelectDate={(d) => {
            setSelectedDate(d);
            setConfirmedAppointment(null);
          }}
          onSelectTime={(t, resolvedDoctorId) => {
            setSelectedTime(t);
            if (resolvedDoctorId) {
              setSelectedDoctorId(resolvedDoctorId);
            }
            setConfirmedAppointment(null);
          }}
          onChangeField={(field, val) => {
            if (field === 'firstName') setFirstName(val);
            if (field === 'lastName') setLastName(val);
            if (field === 'phone') setPhone(val);
            if (field === 'requestDetails') setRequestDetails(val);
          }}
          onSubmitBooking={handleSubmitBooking}
          onResetConfirmation={() => {
            setConfirmedAppointment(null);
            setFirstName('');
            setLastName('');
            setPhone('');
            setRequestDetails('');
            setToothZone('');
            setSelectedTeethFdi([]);
            setSelectedPresetIds([]);
          }}
          confirmedAppointment={confirmedAppointment}
        />

        {mapEnabled && (
          <ClinicLocationSection
            clinicLocation={clinicLocation}
            publicStateLoaded={publicStateLoaded}
          />
        )}
      </main>

      <footer className="relative z-10 bg-white/85 backdrop-blur-xs border-t border-slate-200 py-10">
        <div className="max-w-[1200px] mx-auto px-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-sm text-slate-500">
          <div>
            <p className="font-semibold text-slate-900">Люмен Дент</p>
            <p className="text-xs text-slate-500 mt-1">
              Современная стоматология · Ежедневно 09:00–20:00
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-6 text-xs">
            <a href="#services" className="hover:text-slate-900">
              Услуги
            </a>
            <a href="#dental-map" className="hover:text-slate-900">
              Карта зубов
            </a>
            <a href="#booking" className="hover:text-slate-900">
              Календарь врачей
            </a>
            {mapEnabled && (
              <a href="#clinic-map" className="hover:text-slate-900">
                Карта проезда
              </a>
            )}
            <a
              href={doctorChoiceMode === 'prompt' ? '#booking' : '#booking-form'}
              className="hover:text-slate-900"
            >
              Онлайн-запись
            </a>
            <button
              type="button"
              onClick={() => setPinModalOpen(true)}
              className="text-slate-500 hover:text-slate-900 bg-transparent border-0 p-0 cursor-pointer"
            >
              Кабинет врача
            </button>
          </div>
        </div>
      </footer>

      <BossPinModal
        isOpen={pinModalOpen}
        onClose={() => setPinModalOpen(false)}
        onSuccess={() => {
          setPinModalOpen(false);
          setBossUnlocked(true);
        }}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ClinicAppContent />
    </ErrorBoundary>
  );
}
