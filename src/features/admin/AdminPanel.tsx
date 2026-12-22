"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AuditEntry,
  Center,
  Donation,
  LocationType,
  StaffRole,
  StaffSession,
  Submission,
} from "@/domain/types";
import { isAdminRole } from "@/domain/types";
import {
  deleteCenter,
  fetchAllCenters,
  saveCenter,
  closeCenter,
  confirmCenterOpen,
  type CenterDraft,
} from "@/data/centers";
import {
  fetchAudit,
  fetchSettings,
  fetchSubmissions,
  fetchVolunteerRequests,
  reviewSubmission,
  setMaintenance,
  type VolunteerRequest,
} from "@/data/staff";
import {
  deleteDonation,
  fetchAllDonations,
  saveDonation,
  type DonationDraft,
} from "@/data/donations";
import { getSupabase } from "@/lib/supabase/client";
import { cleanUrl, isEmail } from "@/lib/sanitize";
import { useEmergencyId } from "@/features/app/SiteProvider";
import { Badge, Notice } from "@/ui/primitives";
import { Icon } from "@/ui/icons";
import { useI18n, useTimeAgo } from "@/i18n/context";
import { fetchPendingReports, resolveReports, type ReportGroup } from "@/data/account";
import { fetchPendingManageRequests, type PendingManageRequest } from "@/data/initiatives";
import CenterForm, { type CenterPrefill } from "@/features/admin/CenterForm";
import OrgApprove, { type OrgRegistration } from "@/features/admin/OrgApprove";
import DonationForm from "@/features/admin/DonationForm";
import ZoneEditor, { type ZoneDraft } from "@/features/area/ZoneEditor";
import type { AffectedZone } from "@/domain/area";
import { activeEvents, type EmergencyEvent } from "@/domain/emergencyEvents";
import EventEditor from "@/features/emergency/EventEditor";
import type { DictKey } from "@/i18n";
import { useSite, useSiteHelpers } from "@/features/app/SiteProvider";
import { isDigital } from "@/domain/center";
import { coverageLabel } from "@/features/centers/coverage";
import AdminMetrics from "@/features/admin/AdminMetrics";
import ReverifyQueue from "@/features/admin/ReverifyQueue";
import OfficialPanel from "@/features/admin/OfficialPanel";
import { daysSince, lastTouched } from "@/domain/center";
import { verifyState } from "@/domain/verification";

/** El plazo que el roadmap promete para un aviso o una solicitud: 36 horas. */
const SLA_H = 36;

/**
 * Cuánto lleva esperando algo, con el plazo a la vista: ámbar pasadas 24 horas, rojo y con
 * la palabra «fuera de plazo» pasadas 36. El color nunca va solo.
 */
function Age({ at, now, ago, late }: { at: string; now: number; ago: (iso: string) => string; late: string }) {
  const h = (now - Date.parse(at)) / 3_600_000;
  const cls = h > SLA_H ? "age age-late" : h > 24 ? "age age-warn" : "age";
  return (
    <span className={cls}>
      {h > SLA_H ? <Icon.alert /> : <Icon.clock />}
      {ago(at)}
      {h > SLA_H ? ` · ${late}` : ""}
    </span>
  );
}

type Tab =
  | "activity"
  | "centers"
  | "submissions"
  | "reports"
  | "volunteers"
  | "donations"
  | "events"
  | "area"
  | "official";
type TypeFilter = "all" | "points" | "digital";
type CentersView = "list" | "verify";
type VolView = "requests" | "team";

/** A row of `GET /api/staff/volunteers`. */
interface StaffMember {
  user_id: string;
  role: StaffRole;
  email: string | null;
  created_at: string;
}

/**
 * The digital hints a public submission may carry (see `app/api/suggest/route.ts`, which
 * is the only writer). Read defensively anyway: it is jsonb, and old rows have none.
 */
function digitalHints(sub: Submission): CenterPrefill | null {
  const p = sub.payload;
  if (!p || p.digital !== true) return null;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    type: "digital",
    name: sub.name ?? undefined,
    description: sub.message,
    coverage_regions: strs(p.coverage_regions),
    coverage_municipalities: strs(p.coverage_municipalities),
    website: str(p.website),
    instagram: str(p.instagram),
    whatsapp: str(p.whatsapp),
  };
}

/**
 * A registration from `/organizaciones` (`app/api/suggest/route.ts` writes and checks it):
 * the organisation's own data, ready to become a point. `null` for any other submission.
 */
function orgHints(sub: Submission): OrgRegistration | null {
  const p = sub.payload;
  const source = detectedSource(sub);
  if (!p || (p.org !== true && !source)) return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const name = str(p.name);
  const type = str(p.type);
  if (!name || !type) return null;
  return {
    name,
    type: type as LocationType,
    region: str(p.region),
    address: str(p.place),
    contact: sub.contact,
    detected: source ? { ...source, notes: str(p.notes), quote: sub.message } : undefined,
  };
}

/**
 * De dónde salió algo que HelpMaps encontró solo (`src/lib/news/scout.ts`). La cola de
 * sugerencias admite inserciones públicas, así que esto se lee como dato de fuera: el enlace
 * sólo vale si es http(s).
 */
function detectedSource(sub: Submission): { name: string; url: string } | null {
  const p = sub.payload;
  if (!p || p.detected !== true) return null;
  const url = cleanUrl(p.source_url);
  return url ? { name: typeof p.source_name === "string" ? p.source_name : url, url } : null;
}

/**
 * The team panel.
 *
 * Trust model, inherited from running this for real: volunteers publish LIVE, with no
 * review queue in front of them. What holds the line is that access is revocable and
 * every write is recorded by a database trigger nobody can forget to call. Deleting
 * stays admin-only, because a deleted point is indistinguishable from a closed one to
 * the family that was looking for it.
 *
 * The controls here are the ported ones on purpose: a dashed `.addbtn` for "new", square
 * `.amini` icon actions in a row, `.subcard` for something under review, a real `.switch`
 * for maintenance. They read as the same product as the public side.
 */
export default function AdminPanel({
  session,
  onPinDrag,
  onDraftPin,
  onPendingChange,
  zones,
  onZones,
  events,
  onEvents,
  zoneDraft,
  onZoneDraft,
}: {
  session: StaffSession;
  /** Las zonas afectadas vigentes y el trazo a medio hacer: los tiene la carcasa, porque
   *  el mapa los dibuja y este panel los edita. */
  zones: AffectedZone[];
  onZones: (next: AffectedZone[]) => void;
  events: EmergencyEvent[];
  onEvents: (next: EmergencyEvent[]) => void;
  zoneDraft: ZoneDraft | null;
  onZoneDraft: (next: ZoneDraft | null) => void;
  /** Slot the map's pin-drag writes through, straight into the open form. */
  onPinDrag: React.MutableRefObject<((at: { lat: number; lng: number }) => void) | null>;
  /** Publishes the edited point's coordinates so the map can draw them. */
  onDraftPin: (at: { lat: number; lng: number } | null) => void;
  /**
   * How many items are waiting on someone. The header's staff button wears this as a
   * badge, so a volunteer who closed the panel still sees that something arrived.
   */
  onPendingChange?: (n: number) => void;
}) {
  const site = useSite();
  const helpers = useSiteHelpers();
  const { t } = useI18n();
  const ago = useTimeAgo();
  const isAdmin = isAdminRole(session.role);

  const [tab, setTab] = useState<Tab>("activity");
  const [centers, setCenters] = useState<Center[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [volunteers, setVolunteers] = useState<VolunteerRequest[]>([]);
  const [reports, setReports] = useState<ReportGroup[]>([]);
  // «¿Es tu organización?»: organizaciones que piden gestionar su punto. Van en la misma
  // cola que las sugerencias porque son lo mismo para el equipo — alguien de fuera pide
  // algo que hay que comprobar antes de que salga al mapa.
  const [manageReqs, setManageReqs] = useState<PendingManageRequest[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [donations, setDonations] = useState<Donation[]>([]);
  const [editingDonation, setEditingDonation] = useState<Donation | null>(null);
  const [creatingDonation, setCreatingDonation] = useState(false);
  const [maintenance, setMaintenanceState] = useState(false);
  const [editing, setEditing] = useState<Center | null>(null);
  const [creating, setCreating] = useState(false);
  // Publishing straight from the queue: the form opens pre-filled, and the submission is
  // marked approved once the point is actually saved — not before.
  const [prefill, setPrefill] = useState<CenterPrefill | undefined>(undefined);
  const [fromSubmission, setFromSubmission] = useState<string | null>(null);
  // Un registro de `/organizaciones` que se está aprobando (`OrgApprove`).
  const [approving, setApproving] = useState<{ subId: string; org: OrgRegistration } | null>(null);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [centersView, setCentersView] = useState<CentersView>("list");
  // Sube con cada recarga del panel: el tablero vuelve a contar después de resolver algo.
  const [metricsKey, setMetricsKey] = useState(0);
  // La hora de la última carga: de aquí cuelga «cuánto lleva esperando». Se fija al cargar
  // y no al dibujar, para que un aviso no cambie de color entre dos renders.
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The volunteers tab holds both halves of access: who is asking, and who already has
  // it. Without the second there was no way to take access away from the panel at all.
  const [volView, setVolView] = useState<VolView>("requests");
  /** `null` while it has not been fetched (or needs fetching again). */
  const [team, setTeam] = useState<StaffMember[] | null>(null);

  // La emergencia que se está administrando. En un despliegue que todavía no adoptó la
  // tabla es null, y entonces el panel se comporta como siempre: una sola emergencia
  // implícita, sin filtro y sin sello.
  const emergencyId = useEmergencyId();

  const load = useCallback(async () => {
    const sb = getSupabase();
    if (!sb) return;
    try {
      const [c, sub, vol, log, settings, don, rep, mreq] = await Promise.all([
        fetchAllCenters(sb, emergencyId),
        fetchSubmissions(sb),
        isAdmin ? fetchVolunteerRequests(sb) : Promise.resolve([]),
        fetchAudit(sb),
        fetchSettings(sb),
        site.features.donations ? fetchAllDonations(sb) : Promise.resolve([]),
        // Los avisos los ve TODO el equipo, no sólo los admins: un voluntario que sale a
        // comprobar puntos es justo quien mejor puede resolverlos.
        fetchPendingReports(sb),
        fetchPendingManageRequests(sb),
      ]);
      setCenters(c);
      setSubmissions(sub);
      setVolunteers(vol);
      setReports(rep);
      setManageReqs(mreq);
      setAudit(log);
      setDonations(don);
      setMaintenanceState(settings.maintenance);
      onPendingChange?.(sub.length + vol.length + rep.length + mreq.length);
      setMetricsKey((k) => k + 1);
      setLoadedAt(Date.now());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "load failed");
    }
  }, [isAdmin, onPendingChange, emergencyId]);

  useEffect(() => {
    // Fetch on mount. Every setState inside `load` happens after an await, so this
    // cannot cascade renders the way the rule is guarding against.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch on mount
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return centers.filter((c) => {
      if (typeFilter === "digital" && !isDigital(c)) return false;
      if (typeFilter === "points" && isDigital(c)) return false;
      return !q || c.name.toLowerCase().includes(q);
    });
  }, [centers, query, typeFilter]);

  function closeForm() {
    setEditing(null);
    setCreating(false);
    setPrefill(undefined);
    setFromSubmission(null);
    setApproving(null);
  }

  async function handleSave(draft: CenterDraft, statusChanged: boolean) {
    const sb = getSupabase();
    if (!sb) return;
    await saveCenter(sb, draft, { statusChanged, emergencyId });
    // The point is on the map now, so the submission that asked for it is done.
    if (fromSubmission) await reviewSubmission(sb, fromSubmission, "approved", draft.id);
    closeForm();
    await load();
  }

  /**
   * Aprobar una organización registrada en `/organizaciones`: el punto con lo mínimo, la
   * sugerencia cerrada y la invitación a su correo. Todo lo demás lo completa ella.
   */
  async function handleApprove(draft: CenterDraft) {
    const sb = getSupabase();
    if (!sb || !approving) return;
    const { subId, org } = approving;
    await saveCenter(sb, draft, { statusChanged: false, emergencyId });
    await reviewSubmission(sb, subId, "approved", draft.id);
    closeForm();
    if (org.contact) await inviteManager(draft.id, draft.name, org.contact);
    await load();
  }

  /**
   * La otra mitad de un registro de `/organizaciones`: el punto ya existe, ahora quien lo
   * pidió recibe la invitación para gestionarlo. Con correo se manda; sin correo (un
   * teléfono), el enlace se muestra para pasarlo por WhatsApp. El punto ya está guardado,
   * así que un fallo aquí se avisa sin deshacer nada: la invitación se puede repetir desde
   * «Gestores» en el formulario del punto.
   */
  async function inviteManager(locationId: string, name: string, contact: string) {
    const email = isEmail(contact) ? contact.trim().toLowerCase() : undefined;
    try {
      const res = await fetch("/api/staff/center-invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locationId, email }),
      });
      const data: { url?: string; emailed?: boolean } = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        setNotice(t("admin.org.inviteFailed", { name }));
      } else if (data.emailed) {
        setNotice(t("admin.org.invited", { name, email: email ?? "" }));
      } else {
        setNotice(t("admin.org.inviteLink", { name, url: data.url }));
      }
    } catch {
      setNotice(t("admin.org.inviteFailed", { name }));
    }
  }

  async function handleDelete(center: Center) {
    const sb = getSupabase();
    if (!sb) return;
    if (!window.confirm(t("admin.deleteConfirm", { name: center.name }))) return;
    setBusy(true);
    try {
      await deleteCenter(sb, center.id);
      setEditing(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleMaintenance() {
    const sb = getSupabase();
    if (!sb) return;
    const next = !maintenance;
    setMaintenanceState(next); // optimistic: the switch has to feel instant
    try {
      await setMaintenance(sb, next);
    } catch {
      setMaintenanceState(!next);
      setError(t("admin.saveError"));
    }
  }

  async function review(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Approving a volunteer creates their account, grants the role and emails them the
   * welcome with the manual — all of it server-side, because creating an auth user needs
   * the service role (`/api/staff/volunteers`).
   *
   * The response is not just ok/failed: when the welcome email does not go out it comes
   * back with the single-use set-password LINK, shown here so the admin can pass it on
   * another way. An approved volunteer who never gets in is the same as a rejected one,
   * except nobody notices. No password is generated or displayed any more — the link is
   * what travels, and it expires.
   */
  async function reviewVolunteer(id: string, action: "approve" | "reject") {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/staff/volunteers", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action }),
      });
      const data: { emailed?: boolean; setPasswordUrl?: string; error?: string } = await res
        .json()
        .catch(() => ({}));
      if (!res.ok && res.status !== 207) {
        setError(data.error ?? t("admin.saveError"));
        return;
      }
      if (action === "reject") setNotice(t("admin.volRejected"));
      else if (data.emailed) setNotice(t("admin.volApproved"));
      else setNotice(t("admin.volApprovedNoMail", { p: data.setPasswordUrl ?? "—" }));
      // The team list no longer matches; it is fetched again when next opened.
      if (action === "approve") setTeam(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
    } finally {
      setBusy(false);
    }
  }

  /** Listed through the server route, which checks the caller is an admin first. */
  async function loadTeam() {
    setTeam(null);
    try {
      const res = await fetch("/api/staff/volunteers");
      const data: { staff?: StaffMember[]; error?: string } = await res
        .json()
        .catch(() => ({}));
      if (!res.ok) setError(data.error ?? t("admin.saveError"));
      setTeam(data.staff ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
      setTeam([]);
    }
  }

  function openVolView(next: VolView) {
    setVolView(next);
    if (next === "team" && team === null) void loadTeam();
  }

  /**
   * Takes the volunteer role away. The person keeps their account — profile, favourites,
   * experience — and simply stops seeing the panel. Admin rows never offer this: the
   * route refuses them, so an admin cannot lock the deployment out of itself.
   */
  async function revokeMember(member: StaffMember) {
    const email = member.email ?? member.user_id;
    if (!window.confirm(t("admin.team.revokeConfirm", { email }))) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/staff/volunteers", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: member.user_id }),
      });
      const data: { error?: string } = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? t("admin.saveError"));
        return;
      }
      setTeam((prev) => prev?.filter((m) => m.user_id !== member.user_id) ?? null);
      setNotice(t("admin.team.revoked", { email }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function resendWelcome(member: StaffMember) {
    const email = member.email ?? member.user_id;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/staff/volunteers", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: member.user_id }),
      });
      const data: { emailed?: boolean; error?: string } = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? t("admin.saveError"));
        return;
      }
      setNotice(t(data.emailed ? "admin.team.resent" : "admin.team.resendFailed", { email }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.saveError"));
    } finally {
      setBusy(false);
    }
  }

  if (creatingDonation || editingDonation) {
    return (
      <div className="admwrap-body">
        <div className="wrapline">
          <h1>{editingDonation ? editingDonation.name : t("admin.newDonation")}</h1>
        </div>
        <DonationForm
          donation={editingDonation}
          canDelete={isAdmin}
          onSave={async (draft: DonationDraft) => {
            await review(async () => {
              const sb = getSupabase();
              if (sb) await saveDonation(sb, draft);
            });
            setEditingDonation(null);
            setCreatingDonation(false);
          }}
          onCancel={() => {
            setEditingDonation(null);
            setCreatingDonation(false);
          }}
          onDelete={
            editingDonation
              ? () => {
                  if (!window.confirm(t("admin.deleteConfirm"))) return;
                  void review(async () => {
                    const sb = getSupabase();
                    if (sb) await deleteDonation(sb, editingDonation.id);
                  }).then(() => {
                    setEditingDonation(null);
                    setCreatingDonation(false);
                  });
                }
              : undefined
          }
        />
      </div>
    );
  }

  if (approving) {
    return (
      <div className="admwrap-body">
        <div className="wrapline">
          <h1>{approving.org.name}</h1>
        </div>
        <OrgApprove
          key={approving.subId}
          org={approving.org}
          pinDragRef={onPinDrag}
          onCoordsChange={onDraftPin}
          onApprove={handleApprove}
          onCancel={closeForm}
        />
      </div>
    );
  }

  if (creating || editing) {
    return (
      <div className="admwrap-body">
        <div className="wrapline">
          <h1>{editing ? editing.name : t("admin.newCenter")}</h1>
        </div>
        <CenterForm
          center={editing}
          prefill={editing ? undefined : prefill}
          canDelete={isAdmin}
          onPinDrag={onPinDrag}
          onCoordsChange={onDraftPin}
          onSave={handleSave}
          onCancel={closeForm}
          onDelete={editing ? () => void handleDelete(editing) : undefined}
        />
      </div>
    );
  }

  /**
   * Resolver una solicitud de gestión. Pasa por el servidor sólo para avisar por correo a
   * quien la pidió; el permiso lo da un trigger al aprobar (`db/15_gestion.sql`).
   */
  async function reviewManage(id: string, action: "approve" | "reject") {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/staff/manage-requests", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action }),
      });
      if (!res.ok) {
        setError(t("admin.saveError"));
      } else {
        setNotice(t(action === "approve" ? "admin.manage.approved" : "admin.manage.rejected"));
      }
      await load();
    } catch {
      setError(t("error.network"));
    } finally {
      setBusy(false);
    }
  }

  const pendingTotal = submissions.length + volunteers.length + manageReqs.length;

  // Lo que la cola de re-verificación tiene esperando: el número del conmutador. Sin
  // `useMemo` a propósito: va después de los `return` de los formularios, y un hook ahí
  // cambiaría de orden entre renders. Filtrar unos cientos de filas no se nota.
  const verifyCount = centers.filter((c) => {
    if (!c.active) return false;
    if (c.info?.verified_at && verifyState(c.info.verified_at) !== "verified") return true;
    const d = daysSince(lastTouched(c));
    return d === null || d >= site.map.staleAfterDays;
  }).length;

  const lateLabel = t("metrics.lateShort");

  return (
    <div className="admwrap-body">
      {/* Icon rail, as in the original, and FIRST — flush under the overlay header, so
          the header and the rail read as one control strip the way they do there.
          The words were the port's idea and they cost more than they explained: five
          labelled pills do not fit a 430px column, so the row wrapped to two lines and
          pushed the feed below the fold on a phone. Icons hold one row at any width, and
          the label survives as the tooltip and the accessible name — nothing is lost to a
          screen reader. */}
      <nav className="admtabs admtabs-icons" data-tour="admtabs">
        <TabButton
          id="activity"
          tab={tab}
          onClick={setTab}
          label={t("admin.tab.activity")}
          icon={<Icon.bell />}
        />
        <TabButton
          id="centers"
          tab={tab}
          onClick={setTab}
          label={t("admin.tab.centers")}
          icon={<Icon.hospital />}
        />
        <TabButton
          id="submissions"
          tab={tab}
          onClick={setTab}
          label={t("admin.tab.submissions")}
          icon={<Icon.mail />}
          count={submissions.length + manageReqs.length}
        />
        <TabButton
          id="reports"
          tab={tab}
          onClick={setTab}
          label={t("admin.tab.reports")}
          icon={<Icon.alert />}
          count={reports.length}
        />
        {site.features.donations ? (
          <TabButton
            id="donations"
            tab={tab}
            onClick={setTab}
            label={t("admin.tab.donations")}
            icon={<Icon.heart />}
          />
        ) : null}
        {isAdmin ? (
          <TabButton
            id="volunteers"
            tab={tab}
            onClick={setTab}
            label={t("admin.tab.volunteers")}
            icon={<Icon.volunteer />}
            count={volunteers.length}
          />
        ) : null}
        {/* Sólo admin: la fila de la emergencia la escriben `emergencies_super_write` y
            `emergencies_admin_notice`, y un voluntario no pasa ninguna de las dos. La
            pestaña no está para esconder el botón —la base decide igual—, sino para no
            ofrecer una herramienta que va a fallar al guardar. */}
        {isAdmin ? (
          <TabButton
            id="events"
            tab={tab}
            onClick={setTab}
            label={t("admin.tab.events")}
            icon={<Icon.waves />}
            count={activeEvents(events).length}
          />
        ) : null}
        {isAdmin ? (
          <TabButton
            id="area"
            tab={tab}
            onClick={setTab}
            label={t("admin.tab.area")}
            icon={<Icon.layers />}
            count={zones.length}
          />
        ) : null}
        {/* Publicar como HelpMaps. Sólo admin: lo que sale de aquí va arriba del feed de
            todo el país. */}
        {isAdmin ? (
          <TabButton
            id="official"
            tab={tab}
            onClick={setTab}
            label={t("admin.tab.official")}
            icon={<Icon.news />}
          />
        ) : null}
      </nav>

      {/* No <h1> here: the overlay's own header already says "Panel del equipo" directly
          above this, so a second copy was pure repetition eating the top of a 430px
          column. What is left is the thing the title could not tell you — WHO you are
          signed in as. The session controls (sign-out, password, language) live in the
          avatar menu, once, and the header keeps only the panel's own guide.

          No "back to map" link either: the map is on screen beside this panel and the
          overlay's ← closes it. The old link navigated to `/`, which tore the client tree
          down and re-resolved the session — which is what made it look like a sign-out. */}
      <div className="admhead">
        <span className="admwho">
          <b>{session.email}</b>
          <span className="admrole">{t(`admin.role.${session.role}` as DictKey)}</span>
        </span>
      </div>

      <Notice tone="info">{t("admin.liveNote")}</Notice>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {notice ? <Notice tone="warn">{notice}</Notice> : null}

      {tab === "activity" ? (
        <div className="stack">
          <AdminMetrics reloadKey={metricsKey} />

          {pendingTotal > 0 ? (
            <Notice tone="warn">{t("admin.pending", { n: pendingTotal })}</Notice>
          ) : (
            <p className="mut small">{t("admin.none")}</p>
          )}

          {/* Admin only: switching this on puts a notice across the whole public site. */}
          {isAdmin ? (
            <div className={`maint-toggle${maintenance ? " maint-toggle-on" : ""}`}>
              <div className="maint-toggle-txt">
                <div className="maint-toggle-title">
                  {t("admin.maintenance")}
                  <span className={`maint-pill${maintenance ? " maint-pill-on" : ""}`}>
                    {maintenance ? t("common.yes") : t("common.no")}
                  </span>
                </div>
                <div className="maint-toggle-hint">{t("admin.maintenanceHint")}</div>
              </div>
              <button
                type="button"
                className={`switch${maintenance ? " switch-on" : ""}`}
                role="switch"
                aria-checked={maintenance}
                aria-label={t("admin.maintenance")}
                onClick={() => void toggleMaintenance()}
              >
                <span className="switch-knob" />
              </button>
            </div>
          ) : null}

          <h3 className="mt-h">{t("metrics.recent")}</h3>
          <ul className="feed-list">
            {audit.map((entry) => (
              <li key={entry.id} className={`feed-item feed-${entry.entity}`}>
                <div className="feed-main">
                  <span className="feed-action">{entry.action}</span>
                  {entry.summary ? <span className="feed-sum">{entry.summary}</span> : null}
                </div>
                <div className="feed-meta">
                  <span>{ago(entry.created_at)}</span>
                  <span className="feed-dot">·</span>
                  <span>{entry.actor_email ?? t("admin.systemActor")}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {tab === "centers" ? (
        <div className="seg seg-top" role="group" aria-label={t("admin.tab.centers")}>
          {(["list", "verify"] as CentersView[]).map((v) => (
            <button
              key={v}
              type="button"
              className={`segb${centersView === v ? " segb-on" : ""}`}
              aria-pressed={centersView === v}
              onClick={() => setCentersView(v)}
            >
              {v === "list" ? t("verify.tabList") : t("verify.tabQueue", { n: verifyCount })}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "centers" && centersView === "verify" ? (
        <ReverifyQueue
          centers={centers}
          onEdit={setEditing}
          onVerified={(id, at, managed) =>
            setCenters((prev) =>
              prev.map((c) =>
                c.id === id && c.info
                  ? {
                      ...c,
                      info: {
                        ...c.info,
                        last_confirmed_at: at,
                        verified_at: managed ? at : c.info.verified_at,
                      },
                    }
                  : c,
              ),
            )
          }
        />
      ) : null}

      {tab === "centers" && centersView === "list" ? (
        <div className="stack">
          <button type="button" className="addbtn" onClick={() => setCreating(true)}>
            <Icon.plus />
            {t("admin.newCenter")}
          </button>

          <div className="admsearch">
            <Icon.search />
            <input
              className="admsearch-i"
              value={query}
              placeholder={t("admin.searchCenters")}
              aria-label={t("admin.searchCenters")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="admsearch-x"
                aria-label={t("common.close")}
                onClick={() => setQuery("")}
              >
                ✕
              </button>
            ) : null}
          </div>

          {/* Places or digital initiatives. A single mixed list hid the three digital
              rows among five hundred shelters. */}
          <div className="seg">
            {(["all", "points", "digital"] as TypeFilter[]).map((f) => (
              <button
                key={f}
                type="button"
                className={`segb${typeFilter === f ? " segb-on" : ""}`}
                aria-pressed={typeFilter === f}
                onClick={() => setTypeFilter(f)}
              >
                {t(`admin.filter.${f}` as DictKey)}
              </button>
            ))}
          </div>

          {filtered.length === 0 ? <p className="mut">{t("admin.noCenters")}</p> : null}

          {filtered.map((center) => (
            <div key={center.id} className="arow">
              <div className="ai">
                <div className="aname">{center.name}</div>
                <div className="asub">
                  {t(`type.${center.type}` as DictKey)}
                  {isDigital(center)
                    ? ` · ${coverageLabel(center, helpers.regionLabel, t)}`
                    : center.region
                      ? ` · ${helpers.regionLabel(center.region)}`
                      : ""}
                  {!center.active ? ` · ${t("admin.hidden")}` : ""}
                </div>
                {/* A code the config no longer knows: for a place it is its `region`, for a
                    digital initiative any of its coverage codes (that ring is not drawn). */}
                {(center.region && !helpers.isKnownRegion(center.region)) ||
                center.coverage_regions.some((code) => !helpers.isKnownRegion(code)) ? (
                  <Badge tone="warn">{t("admin.unknownRegion")}</Badge>
                ) : null}
              </div>
              <div className="aacts">
                {/* One tap to confirm a point is still open, without opening the form:
                    this is what a volunteer does after a round of phone calls. */}
                <button
                  type="button"
                  className="amini"
                  disabled={busy}
                  aria-label={t("admin.confirmOpen")}
                  title={t("admin.confirmOpen")}
                  onClick={() =>
                    void review(async () => {
                      const sb = getSupabase();
                      if (sb) await confirmCenterOpen(sb, center.id);
                    })
                  }
                >
                  <Icon.check />
                </button>
                <button
                  type="button"
                  className="amini"
                  aria-label={t("common.edit")}
                  title={t("common.edit")}
                  onClick={() => setEditing(center)}
                >
                  <Icon.pencil />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {tab === "donations" && site.features.donations ? (
        <div className="stack">
          <button type="button" className="addbtn" onClick={() => setCreatingDonation(true)}>
            <Icon.plus />
            {t("admin.newDonation")}
          </button>

          {donations.length === 0 ? <p className="mut">{t("admin.noDonations")}</p> : null}

          {donations.map((d) => (
            <div key={d.id} className="arow">
              <div className="ai">
                <div className="aname">{d.name}</div>
                <div className="asub">
                  {d.description ?? ""}
                  {!d.active ? ` · ${t("admin.hidden")}` : ""}
                </div>
              </div>
              <div className="aacts">
                <button
                  type="button"
                  className="amini"
                  aria-label={t("common.edit")}
                  title={t("common.edit")}
                  onClick={() => setEditingDonation(d)}
                >
                  <Icon.pencil />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {tab === "submissions" ? (
        <div className="stack">
          {submissions.length === 0 && manageReqs.length === 0 ? (
            <p className="mut">{t("admin.none")}</p>
          ) : null}
          {manageReqs.length > 0 ? (
            <>
              <h3 className="fld-sec">{t("admin.manage.title")}</h3>
              <p className="fhint">{t("admin.manage.hint")}</p>
            </>
          ) : null}
          {manageReqs.map((m) => (
            <article key={m.id} className="subcard">
              <div className="subcard-head">
                <span className="subcard-kind">{t("admin.manage.kind")}</span>
                <strong>{m.place}</strong>
                <Age at={m.created_at} now={loadedAt} ago={ago} late={lateLabel} />
              </div>
              <p className="subcard-msg">
                {m.display_name ?? t("account.noName")} · {t("admin.manage.role", { role: m.role })}
                {/* El teléfono entero en una línea: partido por el guion se copia mal. */}
                {m.phone ? (
                  <>
                    {" · "}
                    <a className="nowrap" href={`tel:${m.phone}`}>
                      {m.phone}
                    </a>
                  </>
                ) : null}
              </p>
              {m.proof ? <p className="subcard-msg">{m.proof}</p> : null}
              <div className="subcard-acts">
                <button
                  type="button"
                  className="btnp"
                  disabled={busy}
                  onClick={() => void reviewManage(m.id, "approve")}
                >
                  {t("admin.manage.approve")}
                </button>
                <button
                  type="button"
                  className="btng"
                  disabled={busy}
                  onClick={() => void reviewManage(m.id, "reject")}
                >
                  {t("admin.manage.reject")}
                </button>
              </div>
            </article>
          ))}
          {submissions.map((sub) => (
            <article key={sub.id} className="subcard">
              <div className="subcard-head">
                <span className="subcard-kind">
                  {t(sub.payload?.detected === true ? "admin.detected.kind" : (`suggest.kind.${sub.kind}` as DictKey))}
                </span>
                <Age at={sub.created_at} now={loadedAt} ago={ago} late={lateLabel} />
                {sub.name || sub.contact ? (
                  <span>{[sub.name, sub.contact].filter(Boolean).join(" · ")}</span>
                ) : null}
              </div>
              <p className="subcard-msg">{sub.message}</p>
              {(() => {
                const source = detectedSource(sub);
                return source ? (
                  <a className="subcard-src" href={source.url} target="_blank" rel="noopener noreferrer nofollow">
                    {t("admin.detected.source", { source: source.name })}
                  </a>
                ) : null;
              })()}
              {/* An initiative with no seat says where it helps and how to reach it. Shown
                  as the same tags the public detail view uses, so what the reviewer sees
                  is what would be published. */}
              {(() => {
                const hints = digitalHints(sub);
                if (!hints) return null;
                const regions = hints.coverage_regions ?? [];
                const links = [hints.website, hints.instagram ? `@${hints.instagram}` : null, hints.whatsapp]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <>
                    <div className="dtags">
                      <span className="dtag">{t("type.digital")}</span>
                      {regions.length > 0 ? (
                        regions.map((code) => (
                          <span key={code} className="dtag">
                            {helpers.regionLabel(code)}
                          </span>
                        ))
                      ) : (
                        <span className="dtag">{t("digital.national")}</span>
                      )}
                    </div>
                    {(hints.coverage_municipalities ?? []).length > 0 ? (
                      <p className="small mut">{hints.coverage_municipalities!.join(" · ")}</p>
                    ) : null}
                    {links ? <p className="small mut">{links}</p> : null}
                  </>
                );
              })()}
              <div className="subcard-acts">
                {orgHints(sub) ? (
                  <button
                    type="button"
                    className="btnp"
                    disabled={busy}
                    onClick={() => {
                      const org = orgHints(sub);
                      if (org) setApproving({ subId: sub.id, org });
                    }}
                  >
                    {t(detectedSource(sub) ? "admin.detected.review" : "admin.org.approve")}
                  </button>
                ) : null}
                {digitalHints(sub) ? (
                  <button
                    type="button"
                    className="btnp"
                    disabled={busy}
                    onClick={() => {
                      setPrefill(digitalHints(sub) ?? undefined);
                      setFromSubmission(sub.id);
                      setCreating(true);
                    }}
                  >
                    {t("admin.publishDigital")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={digitalHints(sub) || orgHints(sub) ? "btng" : "btnp"}
                  disabled={busy}
                  onClick={() =>
                    void review(async () => {
                      const sb = getSupabase();
                      if (sb) await reviewSubmission(sb, sub.id, "approved");
                    })
                  }
                >
                  {t("admin.reviewed")}
                </button>
                <button
                  type="button"
                  className="btng"
                  disabled={busy}
                  onClick={() =>
                    void review(async () => {
                      const sb = getSupabase();
                      if (sb) await reviewSubmission(sb, sub.id, "rejected");
                    })
                  }
                >
                  {t("admin.reject")}
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : null}

      {tab === "reports" ? (
        <div className="stack">
          {/* La promesa que sostiene todo el diseño, escrita donde el equipo la lee: estos
              avisos NO cambiaron nada. Los manda gente con cuenta y sin permisos de
              escritura, y el mapa sólo se mueve si alguien de acá lo mueve. */}
          <p className="mut">{t("admin.reports.intro")}</p>
          {reports.length === 0 ? <p className="mut">{t("admin.reports.none")}</p> : null}

          {reports.map((g) => (
            <article key={g.locationId} className="subcard">
              <div className="subcard-head">
                <strong>{g.locationName}</strong>
                {g.region ? <span>{helpers.regionLabel(g.region)}</span> : null}
                {/* El plazo corre desde el aviso MÁS VIEJO del grupo: es el que lleva más
                    tiempo esperando, aunque luego hayan llegado otros. */}
                <Age
                  at={g.reports.reduce((min, r) => (r.createdAt < min ? r.createdAt : min), g.ultimo)}
                  now={loadedAt}
                  ago={ago}
                  late={lateLabel}
                />
              </div>

              {/* El recuento primero, y en grande. La pregunta que resuelve esta pantalla
                  no es "¿le creo a esta persona?" sino "¿le creo a las cinco que dicen lo
                  mismo?" — y esa se responde mucho mejor. */}
              <p className="subcard-msg">
                {g.sigueAbierto > 0 ? t("admin.reports.open", { n: g.sigueAbierto }) : null}
                {g.sigueAbierto > 0 && (g.yaCerro > 0 || g.datoIncorrecto > 0) ? " · " : null}
                {g.yaCerro > 0 ? t("admin.reports.closed", { n: g.yaCerro }) : null}
                {g.yaCerro > 0 && g.datoIncorrecto > 0 ? " · " : null}
                {g.datoIncorrecto > 0 ? t("admin.reports.wrong", { n: g.datoIncorrecto }) : null}
              </p>

              {/* Las notas, con quién las escribió. El nombre para mostrar, nunca el
                  correo: `fetchPendingReports` ni siquiera lo trae. */}
              {g.reports.filter((r) => r.note).length > 0 ? (
                <ul className="feed-list">
                  {g.reports
                    .filter((r) => r.note)
                    .map((r) => (
                      <li key={r.id} className="small">
                        <span className="mut">{r.by ?? t("admin.reports.anon")}: </span>
                        {r.note}
                      </li>
                    ))}
                </ul>
              ) : null}

              <div className="subcard-acts">
                {g.sigueAbierto >= g.yaCerro ? (
                  <button
                    type="button"
                    className="btnp"
                    disabled={busy}
                    onClick={() =>
                      void review(async () => {
                        const sb = getSupabase();
                        if (!sb) return;
                        await confirmCenterOpen(sb, g.locationId);
                        await resolveReports(sb, g.locationId, "applied");
                      })
                    }
                  >
                    {t("admin.reports.confirmOpen")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btnp"
                    disabled={busy}
                    onClick={() =>
                      void review(async () => {
                        const sb = getSupabase();
                        if (!sb) return;
                        await closeCenter(sb, g.locationId);
                        await resolveReports(sb, g.locationId, "applied");
                      })
                    }
                  >
                    {t("admin.reports.confirmClosed")}
                  </button>
                )}

                {/* "Dato incorrecto" no se puede resolver de un clic: hace falta leer la
                    ficha y arreglar lo que esté mal. Este botón lleva ahí. */}
                <button
                  type="button"
                  className="btng"
                  disabled={busy}
                  onClick={() => {
                    const target = centers.find((c) => c.id === g.locationId);
                    if (target) setEditing(target);
                  }}
                >
                  {t("admin.reports.edit")}
                </button>

                <button
                  type="button"
                  className="btng"
                  disabled={busy}
                  onClick={() =>
                    void review(async () => {
                      const sb = getSupabase();
                      if (sb) await resolveReports(sb, g.locationId, "dismissed");
                    })
                  }
                >
                  {t("admin.reports.dismiss")}
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : null}

      {tab === "official" && isAdmin ? <OfficialPanel /> : null}

      {tab === "events" && isAdmin ? (
        <EventEditor emergencyId={emergencyId} events={events} onEvents={onEvents} />
      ) : null}

      {tab === "area" && isAdmin ? (
        <ZoneEditor
          emergencyId={emergencyId}
          zones={zones}
          onZones={onZones}
          draft={zoneDraft}
          onDraft={onZoneDraft}
          canWrite={isAdmin}
        />
      ) : null}

      {tab === "volunteers" && isAdmin ? (
        <div className="stack">
          <div className="seg" role="group" aria-label={t("admin.tab.volunteers")}>
            {(["requests", "team"] as VolView[]).map((v) => (
              <button
                key={v}
                type="button"
                className={`segb${volView === v ? " segb-on" : ""}`}
                aria-pressed={volView === v}
                onClick={() => openVolView(v)}
              >
                {t(`admin.team.view.${v}` as DictKey)}
                {v === "requests" && volunteers.length > 0 ? ` (${volunteers.length})` : ""}
              </button>
            ))}
          </div>

          {volView === "requests" ? (
            <>
              {volunteers.length === 0 ? <p className="mut">{t("admin.none")}</p> : null}
              {volunteers.map((v) => (
                <article key={v.id} className="subcard">
                  <div className="subcard-head">
                    <span className="aname">{v.name}</span>
                    <span>{ago(v.created_at)}</span>
                  </div>
                  <div className="subcard-head">
                    <span>{v.email}</span>
                    {v.phone ? <span>{v.phone}</span> : null}
                    {v.region ? <span>{helpers.regionLabel(v.region)}</span> : null}
                    {v.profile ? <span>{v.profile}</span> : null}
                  </div>
                  {v.motivation ? <p className="subcard-msg">{v.motivation}</p> : null}
                  <div className="subcard-acts">
                    {/* Approve creates the account (or reuses the person's existing one),
                        grants the role and emails the welcome with the manual. Panel access
                        publishes live onto the map, so it stays an explicit human decision. */}
                    <button
                      type="button"
                      className="btnp"
                      disabled={busy}
                      onClick={() => void reviewVolunteer(v.id, "approve")}
                    >
                      {t("admin.approve")}
                    </button>
                    <button
                      type="button"
                      className="btng"
                      disabled={busy}
                      onClick={() => void reviewVolunteer(v.id, "reject")}
                    >
                      {t("admin.reject")}
                    </button>
                  </div>
                </article>
              ))}
            </>
          ) : team === null ? (
            // The rows' own shape while the list arrives, so nothing jumps when it lands.
            <div aria-busy="true" aria-label={t("admin.team.view.team")}>
              {[0, 1, 2].map((i) => (
                <div key={i} className="arow">
                  <div className="ai">
                    <div className="skel skel-title" />
                    <div className="skel skel-line skel-line-short" />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <>
              {team.length === 0 ? <p className="mut">{t("admin.team.empty")}</p> : null}
              <div>
                {team.map((m) => {
                  const self = m.user_id === session.userId;
                  // The route refuses anything but a volunteer, so the UI does not offer it.
                  const revocable = m.role === "volunteer" && !self;
                  return (
                    <div key={m.user_id} className="arow">
                      <div className="ai">
                        <div className="aname">
                          {m.email ?? m.user_id}
                          {self ? ` · ${t("admin.team.you")}` : ""}
                        </div>
                        <div className="asub">
                          {t(`admin.role.${m.role}` as DictKey)} ·{" "}
                          {t("admin.team.since", { ago: ago(m.created_at) })}
                        </div>
                      </div>
                      {revocable ? (
                        <div className="aacts team-acts">
                          <button
                            type="button"
                            className="amini"
                            disabled={busy}
                            aria-label={t("admin.team.resend")}
                            title={t("admin.team.resend")}
                            onClick={() => void resendWelcome(m)}
                          >
                            <Icon.mail />
                          </button>
                          <button
                            type="button"
                            className="amini del"
                            disabled={busy}
                            aria-label={t("admin.team.revoke")}
                            title={t("admin.team.revoke")}
                            onClick={() => void revokeMember(m)}
                          >
                            <Icon.close />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {team.some((m) => m.role !== "volunteer") ? (
                <p className="mut small">{t("admin.team.adminNote")}</p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function TabButton({
  id,
  tab,
  onClick,
  label,
  icon,
  count,
}: {
  id: Tab;
  tab: Tab;
  onClick: (t: Tab) => void;
  label: string;
  icon: React.ReactNode;
  count?: number;
}) {
  return (
    <button
      type="button"
      className={`atab ${tab === id ? "atab-on" : ""}`}
      onClick={() => onClick(id)}
      aria-current={tab === id}
      aria-label={label}
      title={label}
    >
      <span className="atab-ic">{icon}</span>
      {count ? <span className="atab-badge">{count}</span> : null}
    </button>
  );
}
