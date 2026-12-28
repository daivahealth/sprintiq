import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { DashboardLayout } from '../components/layout/DashboardLayout';
import { useAuthStore } from '../lib/stores/auth-store';
import { AdminConfigurationsPage } from '../modules/admin/AdminConfigurationsPage';
import { AdminUsersPage } from '../modules/admin/AdminUsersPage';
import { SyncStatusPage } from '../modules/admin/SyncStatusPage';
import { TrackedDevelopersPage } from '../modules/admin/TrackedDevelopersPage';
import { LoginPage } from '../modules/auth/LoginPage';
import { ProjectActivityBoard } from '../modules/dashboards/activity-boards';
import { DeveloperActivitySection } from '../modules/dashboards/developer-activity/DeveloperActivitySection';
import { DeveloperPage } from '../modules/dashboards/developer-activity/DeveloperPage';
import { OverviewPage } from '../modules/dashboards/developer-activity/OverviewPage';
import { PrStatusPage } from '../modules/dashboards/developer-activity/PrStatusPage';
import { WatchlistPage } from '../modules/dashboards/developer-activity/WatchlistPage';
import {
  EfficiencyBoard,
  FlowBoard,
  ForecastBoard,
  ProductivityBoard,
  SprintHealthBoard,
  SprintRiskBoard,
  VelocityBoard,
} from '../modules/dashboards/boards';
import { DeliveryDashboard } from '../modules/dashboards/DeliveryDashboard';
import { SprintHealthEffortsPage } from '../modules/dashboards/sprint-health/EffortsPage';
import { SprintHealthPeoplePage } from '../modules/dashboards/sprint-health/PeoplePage';
import { SprintHealthVerificationPage } from '../modules/dashboards/sprint-health/VerificationPage';
import { SprintHealthSection } from '../modules/dashboards/sprint-health/SprintHealthSection';
import { TopRepos } from '../modules/dashboards/TopRepos';
import { StyleguidePage } from '../modules/styleguide/StyleguidePage';

function RequireAuth({ children }: { children: JSX.Element }) {
  const authed = useAuthStore((s) => s.isAuthenticated());
  return authed ? children : <Navigate to="/login" replace />;
}

function Page({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <DashboardLayout>{children}</DashboardLayout>
    </RequireAuth>
  );
}

/**
 * `/developer-activity/...` → `/engineering-activity/...`, keeping the subpage
 * and the query string.
 *
 * Rebuilt from the current location rather than pointed at a fixed target: the
 * section carries its range in the URL, so a link shared as
 * `?window=custom&from=2026-04-01&to=2026-06-30` must arrive showing that
 * range, not a default week. Redirecting to a bare overview would drop it
 * silently — the reader would see real numbers for a range they did not ask
 * for, which is the one failure this section is built to prevent.
 */
function LegacyDeveloperActivityRedirect() {
  const { pathname, search } = useLocation();
  return (
    <Navigate
      to={`${pathname.replace('/developer-activity', '/engineering-activity')}${search}`}
      replace
    />
  );
}

function RequireRole({
  role,
  children,
}: {
  role: string;
  children: JSX.Element;
}) {
  const user = useAuthStore((s) => s.user);
  return user?.roles.includes(role) ? children : <Navigate to="/" replace />;
}

/**
 * COMMON dashboards (metric-centric, role-assigned) — not persona pages.
 * The nav is driven by /api/dashboards/assignments per the user's roles.
 */
export function AppRouter() {
  return (
    <Routes>
      {/* Design-system review surface. Dev builds only, and deliberately
          outside RequireAuth/DashboardLayout so it renders with no backend
          and no login — it exists to show the primitives, not the app. */}
      {import.meta.env.DEV ? (
        <Route path="/_styleguide" element={<StyleguidePage />} />
      ) : null}
      <Route path="/login" element={<LoginPage />} />
      {/* `/` lands on Engineering Activity, the first primary board, since
          2026-10-15. Delivery Explorer — the landing page until then — moved
          to the sidebar's Later group and its own path. A redirect, not a
          render, so `/` never shows one page under two URLs. */}
      <Route
        path="/"
        element={
          <RequireAuth>
            <Navigate to="/engineering-activity/overview" replace />
          </RequireAuth>
        }
      />
      <Route path="/delivery-explorer" element={<Page><DeliveryDashboard /></Page>} />
      {/* Sprint Health is the Board plus, for admins, Efforts (ADR-0014) and
          People — the list Efforts shows (2026-12-02) — and Verification
          (ADR-0017, 2026-12-21).
          The Board is the index route — not a redirect — so Velocity's
          `/sprint-health?projects=&sprint=` links keep working unchanged. */}
      <Route path="/sprint-health" element={<Page><SprintHealthSection /></Page>}>
        <Route index element={<SprintHealthBoard />} />
        <Route
          path="efforts"
          element={
            <RequireRole role="admin">
              <SprintHealthEffortsPage />
            </RequireRole>
          }
        />
        <Route
          path="people"
          element={
            <RequireRole role="admin">
              <SprintHealthPeoplePage />
            </RequireRole>
          }
        />
        <Route
          path="verification"
          element={
            <RequireRole role="admin">
              <SprintHealthVerificationPage />
            </RequireRole>
          }
        />
      </Route>
      <Route path="/sprint-risk" element={<Page><SprintRiskBoard /></Page>} />
      <Route path="/velocity" element={<Page><VelocityBoard /></Page>} />
      <Route path="/forecast" element={<Page><ForecastBoard /></Page>} />
      <Route path="/productivity" element={<Page><ProductivityBoard /></Page>} />
      <Route path="/efficiency" element={<Page><EfficiencyBoard /></Page>} />
      <Route path="/flow" element={<Page><FlowBoard /></Page>} />
      <Route path="/project-activity" element={<Page><ProjectActivityBoard /></Page>} />
      {/* Engineering Activity is four subpages under one shell, which owns the
          window and the tab strip (DASHBOARDS.md §4.4). The index redirect
          keeps every existing `/engineering-activity` link working. */}
      <Route path="/engineering-activity" element={<Page><DeveloperActivitySection /></Page>}>
        <Route index element={<Navigate to="overview" replace />} />
        <Route path="overview" element={<OverviewPage />} />
        <Route path="watchlist" element={<WatchlistPage />} />
        <Route path="developer" element={<DeveloperPage />} />
        <Route path="pr-status" element={<PrStatusPage />} />
        <Route
          path="tracked-developers"
          element={
            <RequireRole role="admin">
              <TrackedDevelopersPage />
            </RequireRole>
          }
        />
      </Route>
      {/* The section was called Developer Activity until 2026-08-31. Every link
          to the old path still resolves — including the subpage and the query
          string, which is not incidental: the range lives in the URL
          (`?window=custom&from=&to=`), so redirecting to a bare overview would
          silently drop the range a shared link was pointing at. */}
      <Route
        path="/developer-activity/*"
        element={<LegacyDeveloperActivityRedirect />}
      />
      <Route
        path="/developer-activity"
        element={<LegacyDeveloperActivityRedirect />}
      />
      <Route path="/top-repos" element={<Page><TopRepos /></Page>} />
      {/* Team Capacity was retired into §Watchlist (2026-08-25): it answered
          "who has no PR activity in this window", the same question the
          recency buckets answer over commits, PRs, merges and reviews
          together. Redirected rather than deleted so existing links survive. */}
      <Route
        path="/team-capacity"
        element={<Navigate to="/engineering-activity/watchlist" replace />}
      />
      <Route
        path="/admin/users"
        element={
          <Page>
            <RequireRole role="admin">
              <AdminUsersPage />
            </RequireRole>
          </Page>
        }
      />
      <Route
        path="/admin/configuration"
        element={
          <Page>
            <RequireRole role="admin">
              <AdminConfigurationsPage />
            </RequireRole>
          </Page>
        }
      />
      <Route
        path="/admin/sync-status"
        element={
          <Page>
            <RequireRole role="admin">
              <SyncStatusPage />
            </RequireRole>
          </Page>
        }
      />
      {/* Moved under Engineering Activity on 2026-10-30; old links still land. */}
      <Route
        path="/admin/tracked-developers"
        element={<Navigate to="/engineering-activity/tracked-developers" replace />}
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
