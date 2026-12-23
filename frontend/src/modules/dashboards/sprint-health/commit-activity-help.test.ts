import { describe, expect, it } from 'vitest';
import { BASIS_HELP, STATUS_HELP, metricHelp } from './commit-activity-help';
import { BASIS_LABEL, METRIC_LABEL, STATUS_LABEL } from './verification-format';
import type { VerificationMetric } from './verification-api';

describe('commit activity explanations', () => {
  it('explains every metric, status and basis the app shows', () => {
    for (const m of Object.keys(METRIC_LABEL) as VerificationMetric[]) {
      expect(metricHelp(m).length).toBeGreaterThan(20);
    }
    expect(Object.keys(STATUS_HELP).sort()).toEqual(Object.keys(STATUS_LABEL).sort());
    expect(Object.keys(BASIS_HELP).sort()).toEqual(Object.keys(BASIS_LABEL).sort());
  });

  it('says a closed PR was not merged, so it cannot be read as double counting', () => {
    expect(metricHelp('prsRaised')).toContain('closed without merging');
    expect(metricHelp('prsRaised')).toContain('counted once');
  });

  it('says who is counted, by whether the People list has entries', () => {
    expect(metricHelp('committers', 'people_list')).toContain('Only people on');
    expect(metricHelp('committers', 'everyone')).toContain('Everyone is counted');
    expect(metricHelp('committers')).toContain('When the People list has entries');
  });
});
