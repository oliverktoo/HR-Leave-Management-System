import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';

interface MenuItem {
  path: string;
  icon: string;
  label: string;
}

interface MenuGroup {
  id: string;
  icon: string;
  label: string;
  items: MenuItem[];
}

interface AdminSidebarProps {
  isOpen?: boolean;
  onClose?: () => void;
  onNavigate?: (path: string) => void;
}

export const AdminSidebar = ({ isOpen = false, onClose: _onClose, onNavigate }: AdminSidebarProps) => {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, profile, signOut } = useAuth();
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);

  // Apply auditor-mode class to body so CSS can hide action buttons globally
  useEffect(() => {
    if (profile?.role === 'auditor') {
      document.body.classList.add('auditor-mode');
    } else {
      document.body.classList.remove('auditor-mode');
    }
    return () => document.body.classList.remove('auditor-mode');
  }, [profile?.role]);

  const isActive = (path: string) => {
    // Highlight menu items for the exact route or any nested routes beneath it
    return location.pathname === path || location.pathname.startsWith(`${path}/`);
  };
  const isGroupActive = (group: MenuGroup) => group.items.some(item => location.pathname.startsWith(item.path));

  const toggleGroup = (groupId: string) => {
    setExpandedGroups(prev =>
      prev.includes(groupId)
        ? prev.filter(id => id !== groupId) // collapse if already open
        : [groupId]                          // open this one, close all others
    );
  };

  // Auto-expand group containing active item
  useEffect(() => {
    const menuGroups = getMenuGroups();
    menuGroups.forEach(group => {
      if (group.items.some(item => location.pathname.startsWith(item.path))) {
        setExpandedGroups(prev => prev.includes(group.id) ? prev : [...prev, group.id]);
      }
    });
  }, [location.pathname]);

  const handleNavigation = (path: string) => {
    if (onNavigate) {
      onNavigate(path);
    } else {
      navigate(path);
    }
  };

  // Apply/remove collapsed class to body
  useEffect(() => {
    if (isCollapsed) {
      document.body.classList.add('sidebar-collapsed');
    } else {
      document.body.classList.remove('sidebar-collapsed');
    }
    return () => {
      document.body.classList.remove('sidebar-collapsed');
    };
  }, [isCollapsed]);

  const roleLabel = (role: string) => {
    switch (role) {
      case 'super_admin':    return 'System Administrator';
      case 'hr_admin':       return 'HR Administrator';
      case 'hod':            return 'Head of Department';
      case 'fleet_manager':  return 'Fleet Manager';
      case 'driver':         return 'Driver';
      case 'finance':        return 'Finance Officer';
      case 'ceo':            return 'Chief Executive Officer';
      case 'auditor':        return 'Auditor';
      case 'employee':       return 'Employee';
      default:               return 'User';
    }
  };

  const getUserDisplayName = () => {
    if (profile?.first_name && profile?.last_name) {
      return `${profile.first_name} ${profile.last_name}`;
    }
    return user?.email?.split('@')[0] || 'Admin User';
  };

  const getUserInitials = () => {
    if (profile?.first_name && profile?.last_name) {
      return `${profile.first_name.charAt(0)}${profile.last_name.charAt(0)}`;
    }
    if (user?.email) {
      return user.email.charAt(0).toUpperCase();
    }
    return 'A';
  };

  // ─── Menus ────────────────────────────────────────────────────────────────
  // Every role: approvals first (for approvers), then the work areas, then
  // "Me" (sign in, leave, away plans …) and "My Records". Only pages the role
  // may open are listed (checked against App.tsx). Old features replaced by
  // the 2026-12 attendance redesign (field clock-in/assignments, missed
  // checkouts) stay reachable by address but are no longer in the menus.

  // Day-to-day for everyone
  const ME: MenuItem[] = [
    { path: '/attendance',                  icon: '🕐', label: 'Sign In / Out' },
    { path: '/request-leave',               icon: '📝', label: 'Request Leave' },
    { path: '/leave-history',               icon: '📋', label: 'My Leave' },
    { path: '/attendance/ooo/new',          icon: '📤', label: 'New Away Plan' },
    { path: '/attendance/ooo/my-requests',  icon: '✈️', label: 'My Away Plans' },
    { path: '/my-overtime',                 icon: '⏱️', label: 'My Overtime' },
    { path: '/fleet/trip-request/new',      icon: '➕', label: 'Request a Trip' },
    { path: '/fleet/my-trips',              icon: '🚗', label: 'My Trips' },
  ];
  const MY_RECORDS: MenuItem[] = [
    { path: '/payroll/my-payslips',          icon: '💵', label: 'My Payslips' },
    { path: '/documents',                    icon: '📄', label: 'My Documents' },
    { path: '/my-benefits',                  icon: '🏥', label: 'My Benefits' },
    { path: '/my-training',                  icon: '🎓', label: 'My Training' },
    { path: '/my-appraisal',                 icon: '🌟', label: 'My Appraisal' },
    { path: '/my-schedule',                  icon: '🗓️', label: 'My Schedule' },
    { path: '/my-assets',                    icon: '💻', label: 'My Assets' },
    { path: '/attendance/face-registration', icon: '🤳', label: 'Register My Face' },
    { path: '/exit/request',                 icon: '🚪', label: 'Exit / Resignation' },
  ];
  const meGroups = (meItems: MenuItem[] = ME): MenuGroup[] => [
    { id: 'me',         icon: '👤', label: 'Me',         items: meItems },
    { id: 'my-records', icon: '📁', label: 'My Records', items: MY_RECORDS },
  ];

  const FLEET_ALL: MenuItem[] = [
    { path: '/fleet/dashboard',   icon: '📊', label: 'Fleet Dashboard' },
    { path: '/fleet/vehicles',    icon: '🚙', label: 'Vehicles' },
    { path: '/fleet/drivers',     icon: '🪪', label: 'Drivers' },
    { path: '/fleet/assignments', icon: '📋', label: 'Assignments' },
    { path: '/fleet/requests',    icon: '📝', label: 'All Trip Requests' },
    { path: '/fleet/fuel',        icon: '⛽', label: 'Fuel Records' },
    { path: '/fleet/maintenance', icon: '🔧', label: 'Maintenance' },
    { path: '/fleet/inspections', icon: '🔍', label: 'Inspections' },
    { path: '/fleet/compliance',  icon: '🛡️', label: 'Compliance' },
    { path: '/fleet/analytics',   icon: '📈', label: 'Fleet Analytics' },
    { path: '/fleet/reports',     icon: '📋', label: 'Fleet Reports' },
    { path: '/fleet/budget',      icon: '💰', label: 'Budget & TCO' },
  ];

  const getMenuGroupsForRole = (role: string | null | undefined): MenuGroup[] => {

    // HR admin and super admin
    if (role === 'hr_admin' || role === 'super_admin') {
      return [
        { id: 'overview', icon: '🏠', label: 'Overview', items: [
          { path: '/admin/dashboard',      icon: '📊', label: 'Dashboard' },
          { path: '/attendance/whos-where', icon: '🗺️', label: "Who's Where" },
          { path: '/admin/announcements',  icon: '📢', label: 'Announcements' },
        ]},
        { id: 'approvals', icon: '✅', label: 'Approvals', items: [
          { path: '/approvals',                icon: '📋', label: 'Leave Approvals' },
          { path: '/attendance/review',        icon: '🕔', label: 'Attendance Review' },
          { path: '/attendance/ooo/approvals', icon: '📤', label: 'Away Approvals' },
          { path: '/fleet/trip-approvals',     icon: '🚗', label: 'Trip Approvals' },
          { path: '/admin/overtime',           icon: '⏱️', label: 'Overtime Requests' },
          { path: '/payroll/approvals',        icon: '💵', label: 'Payroll Inbox' },
        ]},
        { id: 'people', icon: '👥', label: 'People', items: [
          { path: '/admin/users',       icon: '👤', label: 'Users' },
          { path: '/admin/employees',   icon: '🧑‍💼', label: 'Employee Profiles' },
          { path: '/org-chart',         icon: '🏛️', label: 'Org Chart' },
          { path: '/admin/contracts',   icon: '📄', label: 'Contracts & Onboarding' },
          { path: '/admin/staff-cards', icon: '🪪', label: 'Staff ID Cards' },
          { path: '/admin/exit',        icon: '🚪', label: 'Exit Management' },
          { path: '/admin/documents',   icon: '📁', label: 'Documents' },
          { path: '/admin/assets',      icon: '💻', label: 'Asset Management' },
        ]},
        { id: 'leave', icon: '🏖️', label: 'Leave', items: [
          { path: '/admin/leave-balances', icon: '💰', label: 'Leave Balances' },
          { path: '/admin/leave-types',    icon: '📝', label: 'Leave Types' },
          { path: '/team-calendar',        icon: '📅', label: 'Team Calendar' },
        ]},
        { id: 'attendance', icon: '🕐', label: 'Attendance', items: [
          { path: '/admin/attendance',               icon: '📋', label: 'Attendance Records' },
          { path: '/admin/attendance/dashboard',     icon: '📡', label: 'Live Dashboard' },
          { path: '/admin/attendance/reports',       icon: '📥', label: 'Monthly Reports' },
          { path: '/admin/rota',                     icon: '🗓️', label: 'Shift Roster' },
          { path: '/attendance/ooo/assignments',     icon: '🏟️', label: 'Team Events' },
          { path: '/attendance/selfie-verification', icon: '🔍', label: 'Selfie Verification' },
        ]},
        { id: 'payroll', icon: '💵', label: 'Payroll', items: [
          { path: '/payroll/dashboard',      icon: '📊', label: 'Payroll Runs' },
          { path: '/payroll/employees',      icon: '🧾', label: 'Pay & Tax Details' },
          { path: '/payroll/exports',        icon: '📤', label: 'KRA & Exports' },
          { path: '/payroll/remittances',    icon: '🏦', label: 'Remittances' },
          { path: '/payroll/consultants',    icon: '🤝', label: 'Consultants' },
          { path: '/attendance/per-diem',    icon: '💳', label: 'Per Diem' },
          { path: '/payroll/per-diem-register', icon: '🧾', label: 'Per Diem Register' },
          { path: '/admin/benefits',         icon: '🏥', label: 'Benefits' },
          { path: '/payroll/salary-changes', icon: '📝', label: 'Salary Change Log' },
          { path: '/payroll/ghost-check',    icon: '👻', label: 'Ghost Worker Check' },
          { path: '/payroll/analytics',      icon: '📈', label: 'Payroll Analytics' },
        ]},
        { id: 'performance', icon: '🌟', label: 'Performance', items: [
          { path: '/admin/recruitment',  icon: '🔍', label: 'Recruitment' },
          { path: '/admin/appraisals',   icon: '🌟', label: 'Appraisals' },
          { path: '/admin/training',     icon: '🎓', label: 'Training & Development' },
          { path: '/admin/disciplinary', icon: '⚖️', label: 'Disciplinary & Grievance' },
        ]},
        { id: 'fleet', icon: '🚗', label: 'Fleet', items: FLEET_ALL },
        { id: 'reports', icon: '📊', label: 'Reports', items: [
          { path: '/admin/analytics',        icon: '📈', label: 'HR Analytics' },
          { path: '/admin/employee-reports', icon: '👥', label: 'Employee Reports' },
          { path: '/admin/reports',          icon: '🏖️', label: 'Leave Reports' },
        ]},
        { id: 'settings', icon: '⚙️', label: 'Settings', items: [
          { path: '/admin/geofence',        icon: '📍', label: 'Office Locations' },
          { path: '/admin/holidays',        icon: '🗓️', label: 'Public Holidays' },
          { path: '/admin/bulk-operations', icon: '📦', label: 'Bulk Operations' },
          { path: '/admin/settings',        icon: '🔧', label: 'System Settings' },
        ]},
        ...meGroups(),
      ];
    }

    // Head of department
    if (role === 'hod') {
      return [
        { id: 'approvals', icon: '✅', label: 'Approvals', items: [
          { path: '/approvals',                icon: '📋', label: 'Leave Approvals' },
          { path: '/attendance/review',        icon: '🕔', label: 'Attendance Review' },
          { path: '/attendance/ooo/approvals', icon: '📤', label: 'Away Approvals' },
          { path: '/fleet/trip-approvals',     icon: '🚗', label: 'Trip Approvals' },
          { path: '/admin/overtime',           icon: '⏱️', label: 'Overtime Requests' },
          { path: '/admin/exit',               icon: '🚪', label: 'Exit Requests' },
        ]},
        { id: 'department', icon: '👥', label: 'My Department', items: [
          { path: '/attendance/whos-where',      icon: '🗺️', label: "Who's Where" },
          { path: '/admin/attendance/dashboard', icon: '📡', label: 'Live Dashboard' },
          { path: '/admin/employees',            icon: '🧑‍💼', label: 'My Staff' },
          { path: '/team-calendar',              icon: '📅', label: 'Team Calendar' },
          { path: '/attendance/ooo/assignments', icon: '🏟️', label: 'Team Events' },
          { path: '/admin/rota',                 icon: '🗓️', label: 'Shift Roster' },
          { path: '/admin/attendance',           icon: '📋', label: 'Attendance Records' },
          { path: '/admin/attendance/reports',   icon: '📥', label: 'Monthly Reports' },
          { path: '/admin/employee-reports',     icon: '📊', label: 'Reports' },
          { path: '/admin/appraisals',           icon: '🌟', label: 'Appraisals' },
          { path: '/admin/recruitment',          icon: '🔍', label: 'Recruitment' },
          { path: '/org-chart',                  icon: '🏛️', label: 'Org Chart' },
        ]},
        ...meGroups(),
      ];
    }

    // Finance
    if (role === 'finance') {
      return [
        { id: 'approvals', icon: '✅', label: 'Approvals', items: [
          { path: '/payroll/approvals',        icon: '💵', label: 'Payroll Inbox' },
          { path: '/attendance/ooo/approvals', icon: '📤', label: 'Away Approvals & Per Diem' },
        ]},
        { id: 'payroll', icon: '💵', label: 'Payroll', items: [
          { path: '/payroll/exports',        icon: '📤', label: 'KRA & Exports' },
          { path: '/payroll/remittances',    icon: '🏦', label: 'Remittances' },
          { path: '/payroll/consultants',    icon: '🤝', label: 'Consultants' },
          { path: '/payroll/per-diem-register', icon: '🧾', label: 'Per Diem Register' },
          { path: '/payroll/salary-changes', icon: '📝', label: 'Salary Change Log' },
          { path: '/payroll/analytics',      icon: '📈', label: 'Payroll Analytics' },
        ]},
        ...meGroups(),
      ];
    }

    // CEO
    if (role === 'ceo') {
      return [
        { id: 'overview', icon: '🏠', label: 'Overview', items: [
          { path: '/admin/dashboard',       icon: '📊', label: 'Dashboard' },
          { path: '/attendance/whos-where', icon: '🗺️', label: "Who's Where" },
          { path: '/admin/analytics',       icon: '📈', label: 'HR Analytics' },
          { path: '/team-calendar',         icon: '📅', label: 'Team Calendar' },
        ]},
        { id: 'approvals', icon: '✅', label: 'Approvals', items: [
          { path: '/payroll/approvals', icon: '💵', label: 'Payroll Inbox' },
          { path: '/admin/overtime',    icon: '⏱️', label: 'Overtime Requests' },
        ]},
        { id: 'people', icon: '👥', label: 'People', items: [
          { path: '/admin/employees',        icon: '🧑‍💼', label: 'Employee Directory' },
          { path: '/org-chart',              icon: '🏛️', label: 'Org Chart' },
          { path: '/admin/employee-reports', icon: '📊', label: 'Employee Reports' },
          { path: '/admin/recruitment',      icon: '🔍', label: 'Recruitment' },
          { path: '/admin/appraisals',       icon: '🌟', label: 'Appraisals' },
          { path: '/admin/disciplinary',     icon: '⚖️', label: 'Disciplinary & Grievance' },
        ]},
        { id: 'leave-attendance', icon: '🕐', label: 'Leave & Attendance', items: [
          { path: '/admin/leave-balances',       icon: '🏖️', label: 'Leave Overview' },
          { path: '/admin/reports',              icon: '📈', label: 'Leave Reports' },
          { path: '/admin/attendance',           icon: '📋', label: 'Attendance Records' },
          { path: '/admin/attendance/dashboard', icon: '📡', label: 'Live Dashboard' },
          { path: '/admin/attendance/reports',   icon: '📥', label: 'Monthly Reports' },
        ]},
        { id: 'payroll', icon: '💵', label: 'Payroll', items: [
          { path: '/payroll/dashboard',      icon: '📊', label: 'Payroll Runs' },
          { path: '/payroll/analytics',      icon: '📈', label: 'Payroll Analytics' },
          { path: '/payroll/salary-changes', icon: '📝', label: 'Salary Change Log' },
          { path: '/payroll/per-diem-register', icon: '🧾', label: 'Per Diem Register' },
        ]},
        { id: 'fleet', icon: '🚗', label: 'Fleet', items: [
          { path: '/fleet/dashboard', icon: '📊', label: 'Fleet Dashboard' },
          { path: '/fleet/analytics', icon: '📈', label: 'Fleet Analytics' },
          { path: '/fleet/reports',   icon: '📋', label: 'Fleet Reports' },
        ]},
        ...meGroups(),
      ];
    }

    // Fleet manager
    if (role === 'fleet_manager') {
      return [
        { id: 'approvals', icon: '✅', label: 'Approvals', items: [
          { path: '/fleet/trip-approvals', icon: '🚗', label: 'Trip Approvals' },
        ]},
        { id: 'fleet', icon: '🚗', label: 'Fleet', items: FLEET_ALL },
        ...meGroups(),
      ];
    }

    // Driver
    if (role === 'driver') {
      return [
        { id: 'driver', icon: '🚗', label: 'Driving', items: [
          { path: '/fleet/driver-dashboard', icon: '📊', label: 'My Driver Dashboard' },
          { path: '/fleet/fuel',             icon: '⛽', label: 'Fuel Records' },
          { path: '/fleet/inspections',      icon: '🔍', label: 'Inspections' },
        ]},
        ...meGroups(),
      ];
    }

    // Auditor — read-only; only pages auditors may open
    if (role === 'auditor') {
      return [
        { id: 'overview', icon: '🏠', label: 'Overview', items: [
          { path: '/admin/dashboard',       icon: '📊', label: 'Dashboard' },
          { path: '/attendance/whos-where', icon: '🗺️', label: "Who's Where" },
          { path: '/admin/analytics',       icon: '📈', label: 'HR Analytics' },
        ]},
        { id: 'people', icon: '👥', label: 'People', items: [
          { path: '/admin/users',            icon: '👤', label: 'Users' },
          { path: '/admin/employees',        icon: '🧑‍💼', label: 'Employee Profiles' },
          { path: '/org-chart',              icon: '🏛️', label: 'Org Chart' },
          { path: '/admin/contracts',        icon: '📄', label: 'Contracts & Onboarding' },
          { path: '/admin/exit',             icon: '🚪', label: 'Exit Management' },
          { path: '/admin/documents',        icon: '📁', label: 'Documents' },
          { path: '/admin/assets',           icon: '💻', label: 'Asset Management' },
          { path: '/admin/employee-reports', icon: '📊', label: 'Employee Reports' },
        ]},
        { id: 'leave', icon: '🏖️', label: 'Leave', items: [
          { path: '/approvals',            icon: '📋', label: 'Leave Requests' },
          { path: '/admin/leave-balances', icon: '💰', label: 'Leave Balances' },
          { path: '/admin/leave-types',    icon: '📝', label: 'Leave Types' },
          { path: '/team-calendar',        icon: '📅', label: 'Team Calendar' },
          { path: '/admin/reports',        icon: '📈', label: 'Leave Reports' },
        ]},
        { id: 'attendance', icon: '🕐', label: 'Attendance', items: [
          { path: '/admin/attendance',           icon: '📋', label: 'Attendance Records' },
          { path: '/admin/attendance/dashboard', icon: '📡', label: 'Live Dashboard' },
          { path: '/admin/attendance/reports',   icon: '📥', label: 'Monthly Reports' },
          { path: '/admin/rota',                 icon: '🗓️', label: 'Shift Roster' },
        ]},
        { id: 'payroll', icon: '💵', label: 'Payroll', items: [
          { path: '/payroll/dashboard', icon: '📊', label: 'Payroll Runs' },
          { path: '/payroll/employees', icon: '🧾', label: 'Pay & Tax Details' },
          { path: '/payroll/exports',   icon: '📤', label: 'KRA & Exports' },
          { path: '/payroll/per-diem-register', icon: '🧾', label: 'Per Diem Register' },
          { path: '/admin/benefits',    icon: '🏥', label: 'Benefits' },
        ]},
        { id: 'performance', icon: '🌟', label: 'Performance', items: [
          { path: '/admin/appraisals',   icon: '🌟', label: 'Appraisals' },
          { path: '/admin/training',     icon: '🎓', label: 'Training & Development' },
          { path: '/admin/disciplinary', icon: '⚖️', label: 'Disciplinary & Grievance' },
        ]},
        { id: 'fleet', icon: '🚗', label: 'Fleet', items: FLEET_ALL.filter(i => !['/fleet/fuel', '/fleet/inspections'].includes(i.path)) },
        { id: 'settings', icon: '⚙️', label: 'Settings', items: [
          { path: '/admin/geofence', icon: '📍', label: 'Office Locations' },
          { path: '/admin/holidays', icon: '🗓️', label: 'Public Holidays' },
          { path: '/admin/settings', icon: '🔧', label: 'System Settings' },
        ]},
        ...meGroups(),
      ];
    }

    // Staff: a few short sections; Sign In / Out stands on its own
    return [
      { id: 'home',     icon: '🏠', label: 'Home',          items: [{ path: '/dashboard',  icon: '🏠', label: 'Home' }] },
      { id: 'sign-in',  icon: '🕐', label: 'Sign In / Out', items: [{ path: '/attendance', icon: '🕐', label: 'Sign In / Out' }] },
      ...meGroups(ME.filter(i => i.path !== '/attendance')).map(g => g.id === 'me' ? { ...g, label: 'My Time & Requests', icon: '🗂️' } : g),
      { id: 'announcements', icon: '📢', label: 'Announcements', items: [{ path: '/announcements', icon: '📢', label: 'Announcements' }] },
      { id: 'my-reports',    icon: '📊', label: 'My Reports',    items: [{ path: '/reports',       icon: '📊', label: 'My Reports' }] },
    ];
  };

  // Merge primary and secondary role menu groups. Everyone already has the
  // staff sections ("Me", "My Records"), so a second role of employee adds nothing.
  const getMenuGroups = (): MenuGroup[] => {
    const primary = getMenuGroupsForRole(profile?.role);
    if (!profile?.secondary_role || profile.secondary_role === 'employee') return primary;

    const secondary = getMenuGroupsForRole(profile.secondary_role);
    const merged: MenuGroup[] = [...primary.map(g => ({ ...g, items: [...g.items] }))];

    for (const sg of secondary) {
      const existing = merged.find(g => g.id === sg.id);
      if (!existing) {
        merged.push(sg);
      } else {
        const existingPaths = new Set(existing.items.map(i => i.path));
        for (const item of sg.items) {
          if (!existingPaths.has(item.path)) {
            existing.items.push(item);
          }
        }
      }
    }
    // "Me" and "My Records" stay at the bottom
    const personal = (g: MenuGroup) => g.id === 'me' || g.id === 'my-records';
    return [...merged.filter(g => !personal(g)), ...merged.filter(personal)];
  };

  const menuGroups = getMenuGroups();

  return (
    <>
      {/* Sidebar Toggle Button */}
      <button
        onClick={() => setIsCollapsed(!isCollapsed)}
        className="sidebar-toggle"
        title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        {isCollapsed ? '→' : '←'}
      </button>

      <div className={`sidebar ${isCollapsed ? 'sidebar-collapsed' : ''} ${isOpen ? 'sidebar-open' : ''}`}>
      <div className="sidebar-header">
        <h1 className="sidebar-title">FKF HR</h1>
        <p className="sidebar-subtitle">
          {({
            hr_admin: 'HR Administration', super_admin: 'System Administration', hod: 'Department Management',
            finance: 'Finance', ceo: 'Executive', fleet_manager: 'Fleet Management', auditor: 'Audit (read-only)',
          } as Record<string, string>)[profile?.role ?? ''] ?? 'Staff Portal'}
        </p>
      </div>
      
      <nav className="sidebar-nav">
        {/* Menu Groups */}
        {menuGroups.map((group) => (
          <div key={group.id} className="nav-group">
            {/* Single item groups render directly */}
            {group.items.length === 1 ? (
              <button 
                onClick={() => handleNavigation(group.items[0].path)}
                className={`nav-link ${isActive(group.items[0].path) ? 'nav-link-active' : 'nav-link-inactive'} w-full text-left`}
              >
                <span className="nav-icon">{group.icon}</span>
                {group.label}
              </button>
            ) : (
              <>
                {/* Group Header */}
                <button 
                  onClick={() => toggleGroup(group.id)}
                  className={`nav-group-header ${isGroupActive(group) ? 'nav-group-active' : ''}`}
                >
                  <span className="nav-icon">{group.icon}</span>
                  <span className="nav-group-label">{group.label}</span>
                  <span className={`nav-group-arrow ${expandedGroups.includes(group.id) ? 'expanded' : ''}`}>
                    ▸
                  </span>
                </button>
                
                {/* Group Items */}
                <div className={`nav-group-items ${expandedGroups.includes(group.id) ? 'expanded' : ''}`}>
                  {group.items.map((item) => (
                    <button 
                      key={item.path}
                      onClick={() => handleNavigation(item.path)}
                      className={`nav-link nav-subitem ${isActive(item.path) ? 'nav-link-active' : 'nav-link-inactive'} w-full text-left`}
                    >
                      <span className="nav-icon">{item.icon}</span>
                      {item.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div style={{
          display: 'flex', alignItems: 'center', gap: '0.75rem',
          padding: '0.75rem', borderRadius: '10px',
          background: 'rgba(255,255,255,0.08)',
          border: '1px solid rgba(255,255,255,0.12)',
          marginBottom: '0.75rem'
        }}>
          {/* Avatar */}
          <div style={{
            width: '2.5rem', height: '2.5rem', borderRadius: '50%', flexShrink: 0,
            background: 'linear-gradient(135deg, #f59e0b, #ef4444)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '0.9rem', fontWeight: 700, color: 'white',
            border: '2px solid rgba(255,255,255,0.25)',
            boxShadow: '0 2px 8px rgba(0,0,0,0.3)'
          }}>
            {getUserInitials()}
          </div>

          {/* Name + Role */}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{
              fontWeight: 700, color: 'white', fontSize: '0.875rem',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              lineHeight: 1.3
            }} title={getUserDisplayName()}>
              {getUserDisplayName()}
            </div>
            {profile?.secondary_role ? (
              <>
                <div style={{
                  fontSize: '0.7rem', color: 'rgba(255,255,255,0.75)',
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  lineHeight: 1.3, marginTop: '1px'
                }}>
                  {roleLabel(profile.role)}
                </div>
                <div style={{
                  fontSize: '0.7rem', color: 'rgba(253,230,138,0.9)',
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  lineHeight: 1.3
                }}>
                  {roleLabel(profile.secondary_role)}
                </div>
              </>
            ) : (
              <div style={{
                fontSize: '0.72rem', color: 'rgba(255,255,255,0.7)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                lineHeight: 1.3, marginTop: '1px',
                textTransform: 'uppercase', letterSpacing: '0.04em'
              }}>
                {roleLabel(profile?.role || '')}
              </div>
            )}
          </div>
        </div>

        <button
          onClick={async () => {
            await signOut();
            handleNavigation('/login');
          }}
          style={{
            width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
            gap: '0.5rem', padding: '0.6rem 1rem', borderRadius: '8px', cursor: 'pointer',
            background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.35)',
            color: 'rgba(255,255,255,0.85)', fontSize: '0.875rem', fontWeight: 500,
            transition: 'all 0.2s'
          }}
          onMouseEnter={e => {
            (e.currentTarget as HTMLButtonElement).style.background = 'rgba(239,68,68,0.35)';
            (e.currentTarget as HTMLButtonElement).style.color = 'white';
          }}
          onMouseLeave={e => {
            (e.currentTarget as HTMLButtonElement).style.background = 'rgba(239,68,68,0.15)';
            (e.currentTarget as HTMLButtonElement).style.color = 'rgba(255,255,255,0.85)';
          }}
        >
          <span style={{ fontSize: '1rem' }}>🚪</span>
          Sign Out
        </button>
      </div>
    </div>
    </>
  );
};
