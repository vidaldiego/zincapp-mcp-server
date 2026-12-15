import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export interface OfficeRosterConfig {
    executable: string
    profile: string
    stateDir: string
}

export function rosterConfigFromEnv(env: NodeJS.ProcessEnv): OfficeRosterConfig | undefined {
    const executable = env.ZINCAPP_ROSTER_CLI
    const profile = env.ZINCAPP_ROSTER_PROFILE
    if (!executable && !profile) return undefined
    if (!executable || !isAbsolute(executable) || !profile || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(profile)) {
        throw new Error('Office roster requires an absolute ZINCAPP_ROSTER_CLI and a fixed ZINCAPP_ROSTER_PROFILE.')
    }
    return { executable, profile, stateDir: join(homedir(), '.local', 'state', 'zincapp-mcp', 'office-roster') }
}
