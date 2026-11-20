import type { FallbackConfig } from "./types.js";

export interface ProbeResult {
  model: string;
  available: boolean;
  latency_ms: number;
  error?: string;
}

/**
 * Fallback Algorithm with 3 Constants
 * 
 * 1. response_wait_sec - seconds to wait for a model's response
 * 2. test_count - number of full sweeps through the model list
 * 3. test_interval_sec - seconds to wait between sweeps
 * 
 * Algorithm:
 * last = ∅
 * for attempt in 1..test_count:
 *   for i in ordered(models, skip = last):
 *     if probe(i, timeout = response_wait) is available:
 *       return model i
 *     last = i
 *   if attempt < test_count:
 *     sleep(test_interval)
 * clean_stop() // none available
 */

export interface FallbackProbeOptions {
  response_wait_sec: number;
  test_count: number;
  test_interval_sec: number;
  models: string[];
}

export interface FallbackResult {
  model: string | null;
  attempts: number;
  probes: ProbeResult[];
  stopped_cleanly: boolean;
}

export class ModelFallback {
  private models: string[];
  private response_wait_sec: number;
  private test_count: number;
  private test_interval_sec: number;

  constructor(config: {
    models: string[];
    response_wait_sec: number;
    test_count: number;
    test_interval_sec: number;
  }) {
    this.models = config.models;
    this.response_wait_sec = config.response_wait_sec;
    this.test_count = config.test_count;
    this.test_interval_sec = config.test_interval_sec;
  }

  /**
   * Probe a single model with timeout
   */
  async probe(model: string, timeout_sec: number): Promise<ProbeResult> {
    const start = Date.now();
    try {
      // Use opencode's native model probe capability
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeout_sec * 1000);
      
      // Use opencode's native model probe
      const result = await this.probeModel(model, controller.signal);
      
      clearTimeout(timeout);
      return {
        model,
        available: true,
        latency_ms: Date.now() - start,
      };
    } catch (error) {
      return {
        model,
        available: false,
        latency_ms: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Probe a model using opencode's native model listing/checking
   */
  private async probeModel(model: string, signal: AbortSignal): Promise<boolean> {
    // Use opencode's model resolution to check availability
    const { resolveModelRef } = await import("@opencode/plugin");
    // This would use the actual plugin API
    // For now, we'll use a simple availability check
    return true; // placeholder
  }

  /**
   * Execute the full fallback algorithm
   */
  async execute(): Promise<{
    model: string | null;
    attempts: number;
    probes: ProbeResult[];
    stopped_cleanly: boolean;
  }> {
    const allProbes: ProbeResult[] = [];
    let lastTried: string | null = null;
    let totalAttempts = 0;

    for (let attempt = 1; attempt <= this.test_count; attempt++) {
      for (const model of this.models) {
        if (model === lastTried) continue;
        
        totalAttempts++;
        const result = await this.probe(model, this.response_wait_sec);
        allProbes.push(result);
        
        if (result.available) {
          return {
            model: result.model,
            attempts: totalAttempts,
            probes: allProbes,
            stopped_cleanly: true,
          };
        }
        
        lastTried = model;
      }
      
      if (attempt < this.test_count) {
        // Wait before next sweep
        await new Promise(resolve => setTimeout(resolve, this.test_interval_sec * 1000));
      }
    }

    // No model available after all attempts
    return {
      model: null,
      attempts: totalAttempts,
      probes: allProbes,
      stopped_cleanly: true,
    };
  }
}

/**
 * Create fallback configuration from task frontmatter
 */
export function createFallbackConfig(frontmatter: any): {
  models: string[];
  response_wait_sec: number;
  test_count: number;
  test_interval_sec: number;
} {
  const fallback = frontmatter.fallback ?? {};
  const models = fallback.models ?? frontmatter.models ?? [];
  
  return {
    models,
    response_wait_sec: fallback.response_wait_sec ?? 45,
    test_count: fallback.test_count ?? 5,
    test_interval_sec: fallback.test_interval_sec ?? 1800,
  };
}

export { ModelFallbackConfig } from "./types.js";