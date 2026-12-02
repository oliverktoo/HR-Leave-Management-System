// Attendance Service - Handles all attendance-related API calls
import { supabase } from '../lib/supabaseClient';
import { Capacitor } from '@capacitor/core';
import { locationService } from './locationService';
import { geofencingService } from './geofencingService';
import { offlineStorage } from './offlineStorageService';
import { loadAllGeofenceConfigs, loadMinGPSAccuracy } from '../config/geofenceConfig';

export interface AttendanceRecord {
  id: string;
  user_id: string;
  employee_id: string;
  employee_name: string;
  check_in_time: string;
  check_out_time: string | null;
  date: string;
  status: 'present' | 'late' | 'half_day' | 'absent';
  location?: string;
  ip_address?: string;
  notes?: string;
  work_hours?: number;
  created_at: string;
  updated_at: string;
}

export interface AttendanceSettings {
  id: string;
  work_start_time: string;
  work_end_time: string;
  late_threshold_minutes: number;
  half_day_hours: number;
  full_day_hours: number;
  grace_period_minutes: number;
  enable_location_tracking: boolean;
  require_checkout: boolean;
}

export interface AttendanceSummary {
  user_id: string;
  employee_id: string;
  full_name: string;
  department_id: string | null;
  department_name?: string;
  email: string;
  days_present: number;
  days_late: number;
  half_days: number;
  total_hours: number;
  month: string;
  report_date: string;
}

export type SignInMode = 'office' | 'field' | 'remote';

export interface CheckInData {
  location?: string;
  mode?: SignInMode;      // migration 088 — default office
  place?: string;         // field: where and what
  notes?: string;
  selfie_url?: string;
  face_match_score?: number | null;
  face_verified_auto?: boolean;
}

// Get today's attendance record for the current user
export const getTodayAttendance = async () => {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return { data: null, error: { message: 'Not authenticated' } };
    }

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    
    const { data, error } = await supabase
      .from('attendance_records')
      .select('*')
      .eq('user_id', user.id)
      .eq('date', today)
      .maybeSingle();

    return { data, error };
  } catch (error) {
    console.error('Error fetching today attendance:', error);
    return { data: null, error };
  }
};

// ─── Device location (best effort) ──────────────────────────────────────────
// The server decides whether this is close enough to an office; the device
// only reports where it is.
export interface DeviceLocation { lat: number; lng: number; accuracy: number | null }

export const getDeviceLocation = async (): Promise<{ location: DeviceLocation | null; error?: string }> => {
  try {
    if (Capacitor.isNativePlatform()) {
      const r = await locationService.getCurrentLocation();
      if (!r.success || !r.coordinates) return { location: null, error: r.error || 'Could not get GPS location' };
      return { location: { lat: r.coordinates.latitude, lng: r.coordinates.longitude, accuracy: r.coordinates.accuracy ?? null } };
    }
    if (!navigator.geolocation) return { location: null, error: 'This browser cannot share your location' };
    return await new Promise(resolve => {
      navigator.geolocation.getCurrentPosition(
        pos => resolve({ location: { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy ?? null } }),
        err => resolve({
          location: null,
          error: err.code === 1
            ? 'Location permission is blocked. Click the lock icon in the address bar, allow Location, then refresh and try again.'
            : 'Location services are off on this device. Turn them on, refresh and try again.',
        }),
        { timeout: 15000, enableHighAccuracy: false, maximumAge: 60000 },
      );
    });
  } catch (e) {
    return { location: null, error: (e as Error).message };
  }
};

// Sign in — the server sets the time and date, checks the office distance,
// works out late/present and requires a selfie (migration 087).
export const checkIn = async (checkInData?: CheckInData) => {
  try {
    const { location, error: locError } = await getDeviceLocation();
    const { data, error } = await supabase.rpc('attendance_sign_in', {
      p_mode:               checkInData?.mode ?? 'office',
      p_place:              checkInData?.place ?? null,
      p_lat:                location?.lat ?? null,
      p_lng:                location?.lng ?? null,
      p_accuracy:           location?.accuracy ?? null,
      p_selfie_url:         checkInData?.selfie_url ?? null,
      p_face_match_score:   checkInData?.face_match_score ?? null,
      p_face_verified_auto: checkInData?.face_verified_auto ?? null,
      p_notes:              checkInData?.notes ?? null,
    });
    if (error && !location && locError && /location/i.test(error.message)) {
      return { data: null, error: { message: locError } };
    }
    return { data: data as AttendanceRecord | null, error };
  } catch (error) {
    console.error('Error checking in:', error);
    return { data: null, error };
  }
};

// Mobile: same as checkIn, but with no signal the sign-in is kept on the phone
// (time + GPS) and sent when back online — the server then marks it for review.
export const mobileCheckIn = async (checkInData?: CheckInData) => {
  try {
    if (navigator.onLine || !Capacitor.isNativePlatform()) return await checkIn(checkInData);

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { data: null, error: { message: 'Not authenticated' } };
    const { location, error: locError } = await getDeviceLocation();
    if (!location) return { data: null, error: { message: `Location required: ${locError}` } };
    if (!offlineStorage.isAvailable()) {
      return { data: null, error: { message: 'Cannot sign in offline - offline storage not available' } };
    }
    const capturedAt = new Date().toISOString();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const offlineId = await offlineStorage.saveAttendance({
      user_id: user.id, employee_id: '', employee_name: '',
      check_in_time: capturedAt, date: today, status: 'present',
      // mode/place ride along in the location text (the phone's offline table has fixed columns)
      location: JSON.stringify({ mode: checkInData?.mode ?? 'office', place: checkInData?.place ?? null,
                                 at: locationService.formatCoordinates(location.lat, location.lng) }),
      coords_lat: location.lat, coords_lng: location.lng,
      notes: checkInData?.notes, created_at: capturedAt,
    });
    return {
      data: {
        id: `offline_${offlineId}`, user_id: user.id, employee_id: '', employee_name: '',
        check_in_time: capturedAt, check_out_time: null, date: today, status: 'present',
        notes: checkInData?.notes, created_at: capturedAt, updated_at: capturedAt,
      } as AttendanceRecord,
      error: null,
      offline: true,
    };
  } catch (error) {
    console.error('Error in mobile check-in:', error);
    return { data: null, error };
  }
};

// Update office presence timestamp (called directly when already confirmed at office)
export const updateOfficePresence = async () => {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { success: false };

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { error } = await supabase.rpc('update_last_office_presence', {
      p_user_id: user.id,
      p_date: today
    });

    if (error) {
      console.error('Error updating office presence:', error);
      return { success: false, error };
    }

    return { success: true };
  } catch (error) {
    console.error('Error updating office presence:', error);
    return { success: false, error };
  }
};

// ─── Presence ping (web + native) ────────────────────────────────────────────
// Called every 10 minutes while the employee has an open attendance record.
// Checks geofence; if at office, updates last_office_presence. Also flags
// presence gaps on still-open records via flag_presence_gaps() RPC.
// Returns whether the employee was confirmed at the office.
export const pingPresenceIfAtOffice = async (): Promise<{
  atOffice: boolean;
  officeName?: string;
  flaggedGap?: boolean;
}> => {
  try {
    // First check if the user has an open record today
    const { data: todayRec } = await getTodayAttendance();
    if (!todayRec || todayRec.check_out_time) {
      // No open record — nothing to ping
      return { atOffice: false };
    }

    let isAtOffice = false;
    let officeName: string | undefined;

    if (Capacitor.isNativePlatform()) {
      const check = await geofencingService.checkIfAtOffice();
      isAtOffice = check.isAtOffice;
      officeName = check.office?.name;
    } else if (navigator.geolocation) {
      // Web path: get browser GPS, check all office geofences
      const coords = await new Promise<GeolocationCoordinates | null>((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve(pos.coords),
          () => resolve(null),
          { timeout: 15000, enableHighAccuracy: true }
        );
      });

      if (coords) {
        const minAccuracy = await loadMinGPSAccuracy();
        if (coords.accuracy <= minAccuracy) {
          const offices = await loadAllGeofenceConfigs();
          for (const office of offices) {
            const dist = locationService.calculateDistance(
              coords.latitude, coords.longitude,
              office.latitude, office.longitude
            );
            if (dist <= office.radius) {
              isAtOffice = true;
              officeName = office.name;
              break;
            }
          }
        }
      }
    }

    if (isAtOffice) {
      await updateOfficePresence();
    }

    // Flag presence gaps on all open records (RPC checks >30min stale presence)
    let flaggedGap = false;
    const { error: flagErr } = await supabase.rpc('flag_presence_gaps');
    if (flagErr) console.warn('flag_presence_gaps error:', flagErr.message);
    else flaggedGap = !isAtOffice; // if not at office, a gap may have been flagged

    return { atOffice: isAtOffice, officeName, flaggedGap };
  } catch (error) {
    console.error('Presence ping error:', error);
    return { atOffice: false };
  }
};

// ─── Late departure check ─────────────────────────────────────────────────────
// Returns true if current EAT time is between 19:00 and 20:00 (7–8pm window)
// and the employee still has an open attendance record.
export const isLateDepatureWindow = async (): Promise<boolean> => {
  try {
    const { data: todayRec } = await getTodayAttendance();
    if (!todayRec || todayRec.check_out_time) return false;

    // Get current hour in EAT using Intl API
    const hourEAT = parseInt(
      new Date().toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', hour: 'numeric', hour12: false }),
      10
    );

    // Late departure window: 19:00–19:59 EAT
    return hourEAT === 19;
  } catch {
    return false;
  }
};

// Pre-checkout location check — call before checkOut() to show a confirmation UI
export const checkLocationForCheckout = async (): Promise<{
  geofenceEnabled: boolean;
  isAtOffice: boolean | null; // null = unknown / not applicable
  distance?: number;
  officeName?: string;
  projectedCheckoutTime?: string; // ISO string — what time will be recorded if away
}> => {
  try {
    const { data: geofenceRows } = await supabase.rpc('get_geofence_config');
    const geofenceConfig = Array.isArray(geofenceRows) ? geofenceRows[0] : geofenceRows;

    if (!geofenceConfig?.enforce_geofence) {
      return { geofenceEnabled: false, isAtOffice: null };
    }

    // Fetch today's record for last_office_presence
    const { data: { user } } = await supabase.auth.getUser();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const { data: todayRecord } = await supabase
      .from('attendance_records')
      .select('last_office_presence')
      .eq('user_id', user!.id)
      .eq('date', today)
      .maybeSingle();

    let isAtOffice: boolean | null = null;
    let distance: number | undefined;
    let officeName: string | undefined;

    if (Capacitor.isNativePlatform()) {
      const { geofencingService } = await import('./geofencingService');
      const check = await geofencingService.checkIfAtOffice();
      isAtOffice = check.isAtOffice;
      distance = check.distance;
      officeName = check.office?.name;
    } else if (navigator.geolocation) {
      const coords = await new Promise<GeolocationCoordinates | null>((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve(pos.coords),
          () => resolve(null),
          { timeout: 15000, enableHighAccuracy: false }
        );
      });

      if (coords) {
        const offices = await loadAllGeofenceConfigs();
        let nearestDist = Infinity;
        let nearestOffice = offices[0];

        for (const office of offices) {
          const dist = locationService.calculateDistance(
            coords.latitude, coords.longitude, office.latitude, office.longitude
          );
          if (dist <= office.radius) {
            isAtOffice = true;
            distance = Math.round(dist);
            officeName = office.name;
            break;
          }
          if (dist < nearestDist) {
            nearestDist = dist;
            nearestOffice = office;
          }
        }
        if (isAtOffice === null) {
          isAtOffice = false;
          distance = Math.round(nearestDist === Infinity ? 0 : nearestDist);
          officeName = nearestOffice?.name;
        }
      }
    }

    // Determine what checkout time would be recorded if the employee is away.
    // Rule:
    //   - last_office_presence recorded TODAY → use it (they left without checking out)
    //   - no presence data → use ACTUAL current time (they are checking out now, remotely)
    //   - 5pm fallback is intentionally removed: it was adding time they didn't work
    let projectedCheckoutTime: string | undefined;
    if (isAtOffice === false) {
      if (todayRecord?.last_office_presence) {
        const presenceDate = new Date(todayRecord.last_office_presence).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
        if (presenceDate === today) {
          projectedCheckoutTime = todayRecord.last_office_presence;
        }
      }
      // No presence data → actual time is the honest answer
      if (!projectedCheckoutTime) {
        projectedCheckoutTime = new Date().toISOString();
      }
    }

    return { geofenceEnabled: true, isAtOffice, distance, officeName, projectedCheckoutTime };
  } catch {
    return { geofenceEnabled: false, isAtOffice: null };
  }
};

// Check out - Update today's attendance record with check-out time
// Enforces office presence: uses last_office_presence if not currently at office
// Sign out — allowed from anywhere; away from the office is noted, not blocked.
export const checkOut = async (notes?: string) => {
  try {
    const { location } = await getDeviceLocation();
    const { data, error } = await supabase.rpc('attendance_sign_out', {
      p_lat: location?.lat ?? null,
      p_lng: location?.lng ?? null,
      p_accuracy: location?.accuracy ?? null,
      p_notes: notes ?? null,
    });
    const rec = data as (AttendanceRecord & { check_out_away?: boolean | null }) | null;
    return {
      data: rec,
      error,
      warning: rec?.check_out_away ? 'You signed out away from the office — this is noted on your record.' : undefined,
    };
  } catch (error) {
    console.error('Error checking out:', error);
    return { data: null, error };
  }
};

// ─── Missed sign-outs and review (migration 087) ────────────────────────────

/** My earlier days (last 14) that were never signed out and not yet declared. */
export const getUnclosedPastDays = async (): Promise<AttendanceRecord[]> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
  const from = new Date(Date.now() - 14 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
  const { data, error } = await supabase.from('attendance_records').select('*')
    .eq('user_id', user.id).lt('date', today).gte('date', from).is('check_out_time', null).order('date');
  if (error) throw error;
  return (data as AttendanceRecord[]) || [];
};

export interface AttendanceSession {
  id: string;
  mode: SignInMode;
  place: string | null;
  started_at: string;
  ended_at: string | null;
  needs_review: boolean;
  review_decision: 'approved' | 'rejected' | null;
  end_away: boolean | null;
}

/** My sessions today (migration 088): office / field / remote, in order. */
export const getTodaySessions = async (): Promise<AttendanceSession[]> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
  const { data, error } = await supabase.from('attendance_sessions')
    .select('id, mode, place, started_at, ended_at, needs_review, review_decision, end_away')
    .eq('user_id', user.id).eq('date', today).order('started_at');
  if (error) return [];   // before migration 088 the table does not exist
  return (data as AttendanceSession[]) || [];
};

/** Where each session was signed in and out (for HOD/HR checks). */
export interface SessionLocation {
  id: string; record_id: string; user_id: string; date: string;
  mode: SignInMode; place: string | null; started_at: string; ended_at: string | null;
  start_lat: number | null; start_lng: number | null; start_accuracy: number | null;
  end_lat: number | null; end_lng: number | null; end_accuracy: number | null;
  distance_m: number | null; needs_review: boolean; review_decision: 'approved' | 'rejected' | null;
}

/** Sessions (with GPS) for a set of day records. RLS: HODs see their department, HR everyone. */
export const getSessionsForRecords = async (recordIds: string[]): Promise<Record<string, SessionLocation[]>> => {
  if (recordIds.length === 0) return {};
  const out: Record<string, SessionLocation[]> = {};
  for (let i = 0; i < recordIds.length; i += 150) {          // keep the URL short
    const { data, error } = await supabase.from('attendance_sessions')
      .select('id, record_id, user_id, date, mode, place, started_at, ended_at, start_lat, start_lng, start_accuracy, ' +
              'end_lat, end_lng, end_accuracy, distance_m, needs_review, review_decision')
      .in('record_id', recordIds.slice(i, i + 150)).order('started_at');
    if (error) return out;   // before migration 088 the table does not exist
    for (const s of (data as unknown as SessionLocation[]) || []) (out[s.record_id] ??= []).push(s);
  }
  return out;
};

/** All sessions on one day, by person (RLS: HODs see their department, HR everyone). */
export const getSessionsForDate = async (date: string): Promise<Record<string, SessionLocation[]>> => {
  const { data, error } = await supabase.from('attendance_sessions')
    .select('id, record_id, user_id, date, mode, place, started_at, ended_at, start_lat, start_lng, start_accuracy, ' +
            'end_lat, end_lng, end_accuracy, distance_m, needs_review, review_decision')
    .eq('date', date).order('started_at');
  if (error) return {};
  const out: Record<string, SessionLocation[]> = {};
  for (const s of (data as unknown as SessionLocation[]) || []) (out[s.user_id] ??= []).push(s);
  return out;
};

/** Standing remote-work permission (HR, or the HOD of the person's department). */
export const setRemoteWorkPermission = async (userId: string, allowed: boolean, note?: string) => {
  const { error } = await supabase.rpc('set_remote_work_permission', {
    p_user_id: userId, p_allowed: allowed, p_note: note ?? null,
  });
  if (error) throw error;
};

/** Say when you finished on a day you forgot to sign out (reviewed by your HOD or HR). */
export const declareFinishTime = async (recordId: string, finishAt: string, reason: string) => {
  const { data, error } = await supabase.rpc('attendance_declare_finish', {
    p_record_id: recordId, p_finish: finishAt, p_reason: reason,
  });
  if (error) throw error;
  return data as AttendanceRecord;
};

export type ReviewRecord = AttendanceRecord & {
  needs_review: boolean; review_reason: string | null; declared_reason: string | null;
  is_offline_sync: boolean; check_out_away?: boolean | null;
};

/** Records waiting for an HOD/HR decision (RLS limits HODs to their department). */
export const getAttendanceForReview = async (): Promise<ReviewRecord[]> => {
  const { data, error } = await supabase.from('attendance_records').select('*')
    .eq('needs_review', true).order('date', { ascending: false }).limit(200);
  if (error) throw error;
  return (data as ReviewRecord[]) || [];
};

export interface ReviewRoute { record_id: string; route: 'hod' | 'hr'; route_reason: string; hod_names: string | null }

/** Who should decide each waiting item (migration 089): HR takes over when the
 *  HOD is on leave, there is none, or 2 working days have passed. */
export const getReviewRouting = async (): Promise<Record<string, ReviewRoute>> => {
  const { data, error } = await supabase.rpc('attendance_review_routing');
  if (error) throw error;
  return Object.fromEntries(((data as ReviewRoute[]) || []).map(r => [r.record_id, r]));
};

export const reviewAttendance = async (recordId: string, approve: boolean, checkOutAt?: string, note?: string) => {
  const { error } = await supabase.rpc('attendance_review', {
    p_record_id: recordId, p_approve: approve, p_check_out: checkOutAt ?? null, p_note: note ?? null,
  });
  if (error) throw error;
};

// Get attendance history for current user
export const getAttendanceHistory = async (
  startDate?: string,
  endDate?: string,
  limit: number = 30
) => {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return { data: null, error: { message: 'Not authenticated' } };
    }

    let query = supabase
      .from('attendance_records')
      .select('*')
      .eq('user_id', user.id)
      .order('date', { ascending: false })
      .limit(limit);

    if (startDate) {
      query = query.gte('date', startDate);
    }
    if (endDate) {
      query = query.lte('date', endDate);
    }

    const { data, error } = await query;
    return { data, error };
  } catch (error) {
    console.error('Error fetching attendance history:', error);
    return { data: null, error };
  }
};

// Get all attendance records (for admin/HOD)
export const getAllAttendanceRecords = async (
  startDate?: string,
  endDate?: string,
  department?: string,
  employeeId?: string
) => {
  try {
    let query = supabase
      .from('attendance_records')
      .select('*')
      .order('date', { ascending: false });

    if (startDate) {
      query = query.gte('date', startDate);
    }
    if (endDate) {
      query = query.lte('date', endDate);
    }
    if (employeeId) {
      query = query.eq('employee_id', employeeId);
    }

    const { data: records, error } = await query;
    
    if (error || !records) {
      return { data: null, error };
    }

    // Fetch user profiles for all records
    const userIds = [...new Set(records.map(r => r.user_id))];
    const { data: profiles } = await supabase
      .from('users_profile')
      .select('id, first_name, last_name, department_id, email, role')
      .in('id', userIds);

    // Fetch departments for all unique department IDs
    const deptIds = [...new Set(profiles?.map(p => p.department_id).filter(Boolean) || [])];
    const { data: departments } = await supabase
      .from('departments')
      .select('id, name')
      .in('id', deptIds);

    // Merge profile data with records and add department names
    const enrichedData = records.map(record => {
      const profile = profiles?.find(p => p.id === record.user_id);
      const department = departments?.find(d => d.id === profile?.department_id);
      return {
        ...record,
        users_profile: profile ? {
          ...profile,
          department_name: department?.name || null
        } : null
      };
    });

    // Apply department filter if specified
    const filteredData = department
      ? enrichedData.filter(r => r.users_profile?.department_id === department)
      : enrichedData;

    return { data: filteredData, error: null };
  } catch (error) {
    console.error('Error fetching all attendance records:', error);
    return { data: null, error };
  }
};

// Get attendance summary (monthly statistics)
export const getAttendanceSummary = async (departmentId?: string) => {
  try {
    let query = supabase
      .from('attendance_summary')
      .select('*')
      .order('full_name');
    
    // Note: attendance_summary view needs to include department_id to filter by department
    // For now, we'll fetch all and filter in memory if department is specified
    const { data, error } = await query;
    
    if (error || !data) return { data: null, error };
    
    // Fetch department names for all unique department IDs
    const deptIds = [...new Set(data.map(d => d.department_id).filter(Boolean))];
    let departmentMap = new Map<string, string>();
    
    if (deptIds.length > 0) {
      const { data: departments } = await supabase
        .from('departments')
        .select('id, name')
        .in('id', deptIds);
      
      departments?.forEach(dept => {
        departmentMap.set(dept.id, dept.name);
      });
    }
    
    // Enrich data with department names
    const enrichedData = data.map(summary => ({
      ...summary,
      department_name: summary.department_id ? departmentMap.get(summary.department_id) : null
    }));
    
    // If department filter is applied, filter by department
    if (departmentId) {
      const filteredData = enrichedData.filter(d => d.department_id === departmentId);
      return { data: filteredData, error: null };
    }

    return { data: enrichedData, error: null };
  } catch (error) {
    console.error('Error fetching attendance summary:', error);
    return { data: null, error };
  }
};

// Get attendance settings
export const getAttendanceSettings = async () => {
  try {
    const { data, error } = await supabase
      .from('attendance_settings')
      .select('*')
      .single();

    return { data, error };
  } catch (error) {
    console.error('Error fetching attendance settings:', error);
    return { data: null, error };
  }
};

// Update attendance settings (admin only)
export const updateAttendanceSettings = async (
  settings: Partial<AttendanceSettings>
) => {
  try {
    const { data: currentSettings } = await getAttendanceSettings();
    
    if (!currentSettings) {
      return { data: null, error: { message: 'Settings not found' } };
    }

    const { data, error } = await supabase
      .from('attendance_settings')
      .update({
        ...settings,
        updated_at: new Date().toISOString(),
      })
      .eq('id', currentSettings.id)
      .select()
      .single();

    return { data, error };
  } catch (error) {
    console.error('Error updating attendance settings:', error);
    return { data: null, error };
  }
};

// Admin: Manually add/correct attendance record
export const createAttendanceRecord = async (
  userId: string,
  employeeId: string,
  employeeName: string,
  checkInTime: string,
  checkOutTime: string | null,
  date: string,
  status: AttendanceRecord['status'],
  notes?: string
) => {
  try {
    const { data, error } = await supabase
      .from('attendance_records')
      .insert([{
        user_id: userId,
        employee_id: employeeId,
        employee_name: employeeName,
        check_in_time: checkInTime,
        check_out_time: checkOutTime,
        date,
        status,
        notes,
      }])
      .select()
      .single();

    return { data, error };
  } catch (error) {
    console.error('Error creating attendance record:', error);
    return { data: null, error };
  }
};

/** HR correction of a day's sign-in/sign-out (migration 096): changes the
 *  sessions too, so the worked hours follow. A reason is required. */
export const correctAttendanceDay = async (
  recordId: string, checkIn: string, checkOut: string | null, status: string | null, reason: string,
) => {
  const { data, error } = await supabase.rpc('attendance_correct_day', {
    p_record_id: recordId, p_check_in: checkIn, p_check_out: checkOut, p_status: status, p_reason: reason,
  });
  return { data: data as AttendanceRecord | null, error };
};

// Admin: Update attendance record
export const updateAttendanceRecord = async (
  recordId: string,
  updates: Partial<AttendanceRecord>
) => {
  try {
    const { data, error } = await supabase
      .from('attendance_records')
      .update({
        ...updates,
        updated_at: new Date().toISOString(),
      })
      .eq('id', recordId)
      .select()
      .single();

    return { data, error };
  } catch (error) {
    console.error('Error updating attendance record:', error);
    return { data: null, error };
  }
};

// Admin: Delete attendance record
export const deleteAttendanceRecord = async (recordId: string) => {
  try {
    const { error } = await supabase
      .from('attendance_records')
      .delete()
      .eq('id', recordId);

    return { data: !error, error };
  } catch (error) {
    console.error('Error deleting attendance record:', error);
    return { data: false, error };
  }
};

// Get attendance statistics for dashboard
export const getAttendanceStats = async (userId?: string) => {
  try {
    const targetUserId = userId || (await supabase.auth.getUser()).data.user?.id;
    
    if (!targetUserId) {
      return { data: null, error: { message: 'User not found' } };
    }

    // Get current month records
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    const startDate = startOfMonth.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { data: records } = await supabase
      .from('attendance_records')
      .select('*')
      .eq('user_id', targetUserId)
      .gte('date', startDate);

    if (!records) {
      return { data: null, error: null };
    }

    const stats = {
      totalDays: records.length,
      presentDays: records.filter(r => r.status === 'present').length,
      lateDays: records.filter(r => r.status === 'late').length,
      halfDays: records.filter(r => r.status === 'half_day').length,
      totalHours: records.reduce((sum, r) => sum + (r.work_hours || 0), 0),
      averageHours: 0,
      checkedInToday: false,
      checkedOutToday: false,
    };

    stats.averageHours = stats.totalDays > 0 
      ? stats.totalHours / stats.totalDays 
      : 0;

    // Check today's status
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const todayRecord = records.find(r => r.date === today);
    if (todayRecord) {
      stats.checkedInToday = true;
      stats.checkedOutToday = !!todayRecord.check_out_time;
    }

    return { data: stats, error: null };
  } catch (error) {
    console.error('Error fetching attendance stats:', error);
    return { data: null, error };
  }
};

// Export attendance data to CSV (for reports)
export const exportAttendanceToCSV = async (
  startDate: string,
  endDate: string,
  department?: string
) => {
  try {
    const { data: records } = await getAllAttendanceRecords(
      startDate,
      endDate,
      department
    );

    if (!records || records.length === 0) {
      return { data: null, error: { message: 'No records found' } };
    }

    // Create CSV content
    const headers = [
      'Date',
      'Employee ID',
      'Employee Name',
      'Department',
      'Check In',
      'Check Out',
      'Work Hours',
      'Status',
      'Notes'
    ].join(',');

    const rows = records.map(record => {
      const userProfile = (record as any).users_profile;
      const employeeName = record.employee_name || 
        (userProfile ? `${userProfile.first_name || ''} ${userProfile.last_name || ''}`.trim() : 'Unknown');
      
      return [
        record.date,
        record.employee_id,
        employeeName,
        userProfile?.department_id || '',
        new Date(record.check_in_time).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }),
        record.check_out_time ? new Date(record.check_out_time).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : 'Not checked out',
        record.work_hours?.toFixed(2) || '0.00',
        record.status,
        record.notes || ''
      ].join(',');
    });

    const csv = [headers, ...rows].join('\n');
    
    // Create blob and download
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `attendance_${startDate}_to_${endDate}.csv`;
    link.click();
    window.URL.revokeObjectURL(url);

    return { data: true, error: null };
  } catch (error) {
    console.error('Error exporting attendance:', error);
    return { data: null, error };
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// LIVE DASHBOARD FUNCTIONS
// ─────────────────────────────────────────────────────────────────────────────

export interface LiveFeedEntry {
  id: string;
  user_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  check_in_time: string;
  check_out_time: string | null;
  last_office_presence: string | null;
  status: AttendanceRecord['status'];
  location: string | null;
  work_hours: number | null;
}

export interface TodayStats {
  clocked_in_now: number;      // checked in, no checkout yet
  on_approved_leave: number;   // approved leave_requests covering today
  on_ooo_assignment: number;   // ooo_requests hr_approved covering today
  late_today: number;          // status = 'late' today
  not_yet_in: number;          // total staff minus (clocked_in + on_leave + on_ooo)
  missing_checkout: number;    // yesterday's records with no checkout
  total_staff: number;
}

export interface DeptBreakdownRow {
  department_id: string;
  department_name: string;
  present: number;
  late: number;
  absent: number;
  on_leave: number;
}

export interface WeeklyTrendEntry {
  date: string;
  present: number;
  late: number;
  absent: number;
}

export interface FlaggedIssue {
  user_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  type: 'repeated_late' | 'missing_checkout' | 'high_overtime';
  detail: string;
}

// Today's live clock-in feed (most recent first)
export const getTodayLiveFeed = async (departmentId?: string): Promise<{ data: LiveFeedEntry[] | null; error: any }> => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const { data: records, error } = await supabase
      .from('attendance_records')
      .select('id, user_id, employee_id, employee_name, check_in_time, check_out_time, last_office_presence, status, location, work_hours')
      .eq('date', today)
      .order('check_in_time', { ascending: false })
      .limit(50);

    if (error || !records) return { data: null, error };

    // Enrich with department
    const userIds = [...new Set(records.map(r => r.user_id))];
    const { data: profiles } = await supabase
      .from('users_profile')
      .select('id, department_id')
      .in('id', userIds);

    const deptIds = [...new Set(profiles?.map(p => p.department_id).filter(Boolean) || [])];
    const { data: departments } = await supabase
      .from('departments')
      .select('id, name')
      .in('id', deptIds);

    const deptMap = new Map(departments?.map(d => [d.id, d.name]) || []);
    const profileMap = new Map(profiles?.map(p => [p.id, p]) || []);

    let enriched: LiveFeedEntry[] = records.map(r => {
      const p = profileMap.get(r.user_id);
      return {
        ...r,
        location: r.location || null,
        work_hours: r.work_hours || null,
        last_office_presence: r.last_office_presence || null,
        department_name: p?.department_id ? (deptMap.get(p.department_id) || null) : null,
      };
    });

    if (departmentId) {
      enriched = enriched.filter(r => {
        const p = profileMap.get(r.user_id);
        return p?.department_id === departmentId;
      });
    }

    return { data: enriched, error: null };
  } catch (err) {
    return { data: null, error: err };
  }
};

// Today's KPI stats
export const getTodayStats = async (departmentId?: string): Promise<{ data: TodayStats | null; error: any }> => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    // Get all non-driver/non-admin staff
    let profileQuery = supabase
      .from('users_profile')
      .select('id, department_id, role')
      .in('role', ['employee', 'hod', 'fleet_manager', 'hr_admin']);
    const { data: allProfiles } = await profileQuery;

    // Filter by department if needed
    const relevantProfiles = departmentId
      ? allProfiles?.filter(p => p.department_id === departmentId)
      : allProfiles;
    const totalStaff = relevantProfiles?.length || 0;
    const relevantIds = relevantProfiles?.map(p => p.id) || [];

    // Today's attendance records
    const { data: todayRecords } = await supabase
      .from('attendance_records')
      .select('user_id, check_out_time, status')
      .eq('date', today)
      .in('user_id', relevantIds);

    const clockedInNow = todayRecords?.filter(r => !r.check_out_time).length || 0;
    const lateToday = todayRecords?.filter(r => r.status === 'late').length || 0;

    // Yesterday's missing checkouts
    const { data: yesterdayRecords } = await supabase
      .from('attendance_records')
      .select('id')
      .eq('date', yesterday)
      .is('check_out_time', null)
      .in('user_id', relevantIds);
    const missingCheckout = yesterdayRecords?.length || 0;

    // Approved leave covering today (regular leave_requests)
    const { data: leaveRecords } = await supabase
      .from('leave_requests')
      .select('user_id')
      .eq('status', 'approved')
      .lte('start_date', today)
      .gte('end_date', today)
      .in('user_id', relevantIds);
    const onApprovedLeave = leaveRecords?.length || 0;

    // OOO assignments approved by HR covering today
    const { data: oooRecords } = await supabase
      .from('ooo_requests')
      .select('user_id')
      .eq('status', 'hr_approved')
      .lte('start_date', today)
      .gte('end_date', today)
      .in('user_id', relevantIds);
    const onOOOAssignment = oooRecords?.length || 0;

    const notYetIn = Math.max(0, totalStaff - clockedInNow - onApprovedLeave - onOOOAssignment);

    return {
      data: {
        clocked_in_now: clockedInNow,
        on_approved_leave: onApprovedLeave,
        on_ooo_assignment: onOOOAssignment,
        late_today: lateToday,
        not_yet_in: notYetIn,
        missing_checkout: missingCheckout,
        total_staff: totalStaff,
      },
      error: null,
    };
  } catch (err) {
    return { data: null, error: err };
  }
};

// Department attendance breakdown for today
export const getDeptBreakdown = async (): Promise<{ data: DeptBreakdownRow[] | null; error: any }> => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { data: departments } = await supabase
      .from('departments')
      .select('id, name')
      .order('name');

    if (!departments) return { data: [], error: null };

    // Today's records
    const { data: todayRecords } = await supabase
      .from('attendance_records')
      .select('user_id, status, check_out_time')
      .eq('date', today);

    // Profiles with department
    const { data: profiles } = await supabase
      .from('users_profile')
      .select('id, department_id')
      .in('role', ['employee', 'hod', 'fleet_manager', 'hr_admin']);

    // Approved leave today (regular leave)
    const { data: leaveRecords } = await supabase
      .from('leave_requests')
      .select('user_id')
      .eq('status', 'approved')
      .lte('start_date', today)
      .gte('end_date', today);

    // OOO assignments approved by HR today
    const { data: oooRecords } = await supabase
      .from('ooo_requests')
      .select('user_id')
      .eq('status', 'hr_approved')
      .lte('start_date', today)
      .gte('end_date', today);

    // Merge both into a single "away" set
    const awayUserIds = new Set([
      ...(leaveRecords?.map(l => l.user_id) || []),
      ...(oooRecords?.map(o => o.user_id) || []),
    ]);
    const rows: DeptBreakdownRow[] = departments.map(dept => {
      const deptProfiles = profiles?.filter(p => p.department_id === dept.id) || [];
      const deptUserIds = new Set(deptProfiles.map(p => p.id));
      const deptAttendance = todayRecords?.filter(r => deptUserIds.has(r.user_id)) || [];

      const present = deptAttendance.filter(r => r.status === 'present').length;
      const late = deptAttendance.filter(r => r.status === 'late').length;
      const onLeave = deptProfiles.filter(p => awayUserIds.has(p.id)).length;
      const absent = Math.max(0, deptProfiles.length - present - late - onLeave);

      return { department_id: dept.id, department_name: dept.name, present, late, absent, on_leave: onLeave };
    });

    return { data: rows.filter(r => r.present + r.late + r.absent + r.on_leave > 0 || true), error: null };
  } catch (err) {
    return { data: null, error: err };
  }
};

// Last 7 days attendance trend
export const getWeeklyTrend = async (departmentId?: string): Promise<{ data: WeeklyTrendEntry[] | null; error: any }> => {
  try {
    const entries: WeeklyTrendEntry[] = [];
    const today = new Date();

    // Get profiles
    let profileQuery = supabase
      .from('users_profile')
      .select('id, department_id')
      .in('role', ['employee', 'hod', 'fleet_manager', 'hr_admin']);
    const { data: profiles } = await profileQuery;
    const relevantIds = departmentId
      ? profiles?.filter(p => p.department_id === departmentId).map(p => p.id) || []
      : profiles?.map(p => p.id) || [];
    const totalStaff = relevantIds.length;

    // Last 7 days records in one query
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(today.getDate() - 6);
    const startDate = sevenDaysAgo.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const endDate = today.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { data: records } = await supabase
      .from('attendance_records')
      .select('date, user_id, status')
      .gte('date', startDate)
      .lte('date', endDate)
      .in('user_id', relevantIds);

    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
      const dayRecords = records?.filter(r => r.date === dateStr) || [];
      const present = dayRecords.filter(r => r.status === 'present').length;
      const late = dayRecords.filter(r => r.status === 'late').length;
      const absent = Math.max(0, totalStaff - present - late);
      entries.push({ date: dateStr, present, late, absent });
    }

    return { data: entries, error: null };
  } catch (err) {
    return { data: null, error: err };
  }
};

// Flagged issues: repeated lateness, missing checkouts from yesterday
export const getFlaggedIssues = async (departmentId?: string): Promise<{ data: FlaggedIssue[] | null; error: any }> => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    const fiveDaysAgo = new Date(Date.now() - 5 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { data: profiles } = await supabase
      .from('users_profile')
      .select('id, first_name, last_name, department_id, employee_id')
      .in('role', ['employee', 'hod', 'fleet_manager', 'hr_admin']);

    const deptIds = [...new Set(profiles?.map(p => p.department_id).filter(Boolean) || [])];
    const { data: departments } = await supabase
      .from('departments')
      .select('id, name')
      .in('id', deptIds);
    const deptMap = new Map(departments?.map(d => [d.id, d.name]) || []);

    const relevantProfiles = departmentId
      ? profiles?.filter(p => p.department_id === departmentId)
      : profiles;
    const relevantIds = relevantProfiles?.map(p => p.id) || [];
    const profileMap = new Map(relevantProfiles?.map(p => [p.id, p]) || []);

    // Records last 5 days
    const { data: recentRecords } = await supabase
      .from('attendance_records')
      .select('user_id, date, status, check_out_time, work_hours')
      .gte('date', fiveDaysAgo)
      .lte('date', today)
      .in('user_id', relevantIds);

    const issues: FlaggedIssue[] = [];

    // Repeated late (≥3 in last 5 days)
    const lateCountMap = new Map<string, number>();
    recentRecords?.filter(r => r.status === 'late').forEach(r => {
      lateCountMap.set(r.user_id, (lateCountMap.get(r.user_id) || 0) + 1);
    });
    lateCountMap.forEach((count, userId) => {
      if (count >= 3) {
        const p = profileMap.get(userId);
        if (p) {
          issues.push({
            user_id: userId,
            employee_id: p.employee_id,
            employee_name: `${p.first_name} ${p.last_name}`,
            department_name: p.department_id ? (deptMap.get(p.department_id) || null) : null,
            type: 'repeated_late',
            detail: `Late ${count} of the last 5 days`,
          });
        }
      }
    });

    // Missing checkout yesterday
    const yesterdayMissing = recentRecords?.filter(r => r.date === yesterday && !r.check_out_time) || [];
    yesterdayMissing.forEach(r => {
      const p = profileMap.get(r.user_id);
      if (p) {
        issues.push({
          user_id: r.user_id,
          employee_id: p.employee_id,
          employee_name: `${p.first_name} ${p.last_name}`,
          department_name: p.department_id ? (deptMap.get(p.department_id) || null) : null,
          type: 'missing_checkout',
          detail: 'Did not clock out yesterday',
        });
      }
    });

    // High overtime today (work_hours > 10)
    const todayRecords = recentRecords?.filter(r => r.date === today && r.work_hours && r.work_hours > 10) || [];
    todayRecords.forEach(r => {
      const p = profileMap.get(r.user_id);
      if (p) {
        issues.push({
          user_id: r.user_id,
          employee_id: p.employee_id,
          employee_name: `${p.first_name} ${p.last_name}`,
          department_name: p.department_id ? (deptMap.get(p.department_id) || null) : null,
          type: 'high_overtime',
          detail: `${r.work_hours?.toFixed(1)}h logged today`,
        });
      }
    });

    return { data: issues, error: null };
  } catch (err) {
    return { data: null, error: err };
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// OOO STAFF ON DASHBOARD
// ─────────────────────────────────────────────────────────────────────────────

export interface OOOStaffEntry {
  user_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  ooo_type: string;
  assignment_title: string | null;
  start_date: string;
  end_date: string;
}

export const getTodayOOOStaff = async (): Promise<{ data: OOOStaffEntry[] | null; error: any }> => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

    const { data: requests, error } = await supabase
      .from('ooo_requests')
      .select('id, user_id, employee_id, absence_type, start_date, end_date, assignment_id')
      .eq('status', 'hr_approved')
      .lte('start_date', today)
      .gte('end_date', today);

    if (error || !requests) return { data: null, error };

    const userIds = [...new Set(requests.map((r: any) => r.user_id))];
    const { data: profiles } = await supabase
      .from('users_profile')
      .select('id, first_name, last_name, department_id')
      .in('id', userIds);

    const deptIds = [...new Set(profiles?.map((p: any) => p.department_id).filter(Boolean) || [])];
    const { data: departments } = await supabase
      .from('departments').select('id, name').in('id', deptIds);

    const deptMap = new Map(departments?.map((d: any) => [d.id, d.name]) || []);
    const profileMap = new Map(profiles?.map((p: any) => [p.id, p]) || []);

    const assignmentIds = [...new Set(requests.map((r: any) => r.assignment_id).filter(Boolean))];
    const assignmentMap = new Map<string, string>();
    if (assignmentIds.length > 0) {
      const { data: assignments } = await supabase
        .from('ooo_assignments').select('id, title').in('id', assignmentIds);
      assignments?.forEach((a: any) => assignmentMap.set(a.id, a.title));
    }

    const entries: OOOStaffEntry[] = requests.map((r: any) => {
      const p = profileMap.get(r.user_id) as any;
      return {
        user_id: r.user_id,
        employee_id: r.employee_id,
        employee_name: p ? `${p.first_name} ${p.last_name}` : r.employee_id,
        department_name: p?.department_id ? (deptMap.get(p.department_id) as string || null) : null,
        ooo_type: r.absence_type,
        assignment_title: r.assignment_id ? (assignmentMap.get(r.assignment_id) || null) : null,
        start_date: r.start_date,
        end_date: r.end_date,
      };
    });

    return { data: entries, error: null };
  } catch (err) {
    return { data: null, error: err };
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// EMPLOYEE ATTENDANCE REPORT (with OOO merged)
// ─────────────────────────────────────────────────────────────────────────────

export interface OOOAttendanceRow {
  id: string;
  date: string;
  row_type: 'attendance' | 'ooo';
  check_in_time?: string | null;
  check_out_time?: string | null;
  status?: string;
  work_hours?: number | null;
  notes?: string | null;
  ooo_type?: string;
  ooo_title?: string;
  employee_id: string;
  employee_name: string;
}

export const getEmployeeAttendanceReport = async (
  employeeId: string,
  startDate: string,
  endDate: string
): Promise<{ data: OOOAttendanceRow[] | null; error: any; employeeName?: string; department?: string }> => {
  try {
    const { data: profileRow } = await supabase
      .from('users_profile')
      .select('id, first_name, last_name, employee_id, department_id')
      .eq('employee_id', employeeId)
      .single();

    if (!profileRow) return { data: null, error: { message: 'Employee not found' } };

    const empName = `${profileRow.first_name} ${profileRow.last_name}`;

    let deptName = '';
    if (profileRow.department_id) {
      const { data: dept } = await supabase
        .from('departments').select('name').eq('id', profileRow.department_id).single();
      deptName = dept?.name || '';
    }

    // Attendance records
    const { data: records } = await supabase
      .from('attendance_records')
      .select('*')
      .eq('employee_id', employeeId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true });

    // Approved OOO requests overlapping the period
    const { data: oooRequests } = await supabase
      .from('ooo_requests')
      .select('id, absence_type, start_date, end_date, assignment_id')
      .eq('user_id', profileRow.id)
      .eq('status', 'hr_approved')
      .lte('start_date', endDate)
      .gte('end_date', startDate);

    const assignmentIds = [...new Set((oooRequests || []).map((r: any) => r.assignment_id).filter(Boolean))];
    const assignmentMap = new Map<string, string>();
    if (assignmentIds.length > 0) {
      const { data: assignments } = await supabase
        .from('ooo_assignments').select('id, title').in('id', assignmentIds);
      assignments?.forEach((a: any) => assignmentMap.set(a.id, a.title));
    }

    const attendanceRows: OOOAttendanceRow[] = (records || []).map((r: any) => ({
      id: r.id,
      date: r.date,
      row_type: 'attendance',
      check_in_time: r.check_in_time,
      check_out_time: r.check_out_time,
      status: r.status,
      work_hours: r.work_hours,
      notes: r.notes,
      employee_id: r.employee_id,
      employee_name: empName,
    }));

    // Expand OOO requests into per-day rows
    const attendanceDates = new Set(attendanceRows.map(r => r.date));
    const oooRows: OOOAttendanceRow[] = [];

    for (const ooo of (oooRequests || [])) {
      const clampStart = ooo.start_date < startDate ? startDate : ooo.start_date;
      const clampEnd   = ooo.end_date   > endDate   ? endDate   : ooo.end_date;
      const cur = new Date(clampStart);
      const end = new Date(clampEnd);

      while (cur <= end) {
        const dateStr = cur.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
        if (!attendanceDates.has(dateStr)) {
          oooRows.push({
            id: `ooo-${ooo.id}-${dateStr}`,
            date: dateStr,
            row_type: 'ooo',
            ooo_type: ooo.absence_type,
            ooo_title: ooo.assignment_id
              ? (assignmentMap.get(ooo.assignment_id) || 'OOO Assignment')
              : 'OOO',
            employee_id: employeeId,
            employee_name: empName,
          });
        }
        cur.setDate(cur.getDate() + 1);
      }
    }

    const merged = [...attendanceRows, ...oooRows].sort((a, b) => a.date.localeCompare(b.date));
    return { data: merged, error: null, employeeName: empName, department: deptName };
  } catch (err) {
    return { data: null, error: err };
  }
};
