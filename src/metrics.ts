import { IMetricsComponent } from '@well-known-components/interfaces'
import { metricDeclarations as logsMetricsDeclarations } from '@well-known-components/logger'
import { getDefaultHttpMetrics } from '@dcl/http-server'
import { validateMetricsDeclaration } from '@dcl/metrics'

export const metricDeclarations = {
  ...getDefaultHttpMetrics(),
  ...logsMetricsDeclarations,
  linker_ping_counter: {
    help: 'Count calls to ping',
    type: IMetricsComponent.CounterType,
    labelNames: ['pathname']
  },
  linker_entity_upload_counter: {
    help: 'Count entity upload requests',
    type: IMetricsComponent.CounterType,
    labelNames: ['status']
  },
  linker_catalyst_throttled_counter: {
    help: 'Count catalyst 429s; all linker users share the catalyst quotas of one wallet and IP',
    type: IMetricsComponent.CounterType,
    labelNames: ['partial']
  }
}

// type assertions
validateMetricsDeclaration(metricDeclarations)
