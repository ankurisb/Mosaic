package ai.ugx.mosaic.connector;

import com.inductiveautomation.ignition.common.licensing.LicenseState;
import com.inductiveautomation.ignition.gateway.model.AbstractGatewayModuleHook;
import com.inductiveautomation.ignition.gateway.model.GatewayContext;

public class GatewayHook extends AbstractGatewayModuleHook {
    private GatewayContext context;
    @Override public void setup(GatewayContext ctx) { this.context = ctx; }
    @Override public void startup(LicenseState activationState) { }
    @Override public void shutdown() { }
}
