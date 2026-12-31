import { Module } from '@nestjs/common';
import { CollectorsModule } from '../../collectors/collectors.module';
import { CorrelationModule } from '../../correlation/correlation.module';
import { MetricsModule } from '../../metrics/metrics.module';
import { CodeModule } from '../code/code.module';
import { ConnectionsModule } from '../connections/connections.module';
import { PlanningModule } from '../planning/planning.module';
import { CatalogController } from './catalog.controller';
import { DashboardsController } from './dashboards.controller';
import { DashboardsService } from './dashboards.service';
import { DeveloperRolesController } from './developer-roles.controller';
import { InsightsController } from './insights.controller';
import { QualityController } from './quality.controller';
import { ReleasePlanController } from './release-plan.controller';
import { SprintHealthPeopleController } from './sprint-health-people.controller';
import { SprintVerificationController } from './sprint-verification.controller';
import { TeamActivityController } from './team-activity.controller';
import { TrackedDevelopersController } from './tracked-developers.controller';
import { WatchlistExclusionsController } from './watchlist-exclusions.controller';

/** BC-13 Dashboards & Reporting (read-model / BFF) + entity catalogs. */
@Module({
  imports: [
    MetricsModule,
    CodeModule,
    PlanningModule,
    CorrelationModule,
    // Read-only: the freshness endpoint reports collector/connection state.
    // BC-13 never calls a source API itself (api/README.md §0).
    ConnectionsModule,
    // Read-only audit-route lag for the freshness endpoint (2026-10-19).
    CollectorsModule,
  ],
  controllers: [
    DashboardsController,
    CatalogController,
    InsightsController,
    QualityController,
    ReleasePlanController,
    TeamActivityController,
    TrackedDevelopersController,
    SprintHealthPeopleController,
    SprintVerificationController,
    WatchlistExclusionsController,
    DeveloperRolesController,
  ],
  providers: [DashboardsService],
  exports: [DashboardsService],
})
export class DashboardsModule {}
