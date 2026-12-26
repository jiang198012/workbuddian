import { acpAgentName, splitCommandLine } from '../../shared/acpAgents';
import { AcpProvider } from '../acp/provider';
import { createGenericProfile, type GenericProfile } from './profile';

/** 通用后端：用户填启动命令，就能接入任何遵守 ACP 标准的智能体 */
export class GenericAcpProvider extends AcpProvider {
    private readonly agent = this.profile as GenericProfile;

    constructor(timeout?: number) { super(createGenericProfile(), timeout); }

    get agentName(): string { return this.agent.standard.label; }

    setAgentCommand(line: string): void {
        const [command = '', ...args] = splitCommandLine(line);
        const argsChanged = args.join('\n') !== this.agent.acpArgs.join('\n');
        this.agent.standard.label = acpAgentName(line);
        this.agent.acpArgs = args;
        this.client.setCliPath(command); // 命令变了会自己重启
        if (argsChanged) this.restartProcess();
    }

    setNodePath(path: string): void { this.client.setNodePath(path); }

    /** 只有 CodeBuddy 用得到；main.ts 会对所有后端调用 */
    setCodebuddyPath(_path: string): void {}
    setCustomAgentsJson(_json: string): void {}
}
