import { Module } from '@nestjs/common';
import { CodeModule } from '../modules/code/code.module';
import { PlanningModule } from '../modules/planning/planning.module';
import { CorrelationSchedulerService } from './correlation-scheduler.service';
import { CorrelationService } from './correlation.service';
import { DeveloperIdentityService } from './developer-identity.service';
import { IdentityOverridesService } from './identity-overrides.service';

/** BC-5 Correlation & Delivery Graph. */
@Module({
  imports: [PlanningModule, CodeModule],
  providers: [
    CorrelationService,
    CorrelationSchedulerService,
    DeveloperIdentityService,
    IdentityOverridesService,
  ],
  exports: [
    CorrelationService,
    DeveloperIdentityService,
    IdentityOverridesService,
  ],
})
export class CorrelationModule {}
