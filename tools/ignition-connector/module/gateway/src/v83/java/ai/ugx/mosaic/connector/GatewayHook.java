package ai.ugx.mosaic.connector;

import com.inductiveautomation.ignition.common.licensing.LicenseState;
import com.inductiveautomation.ignition.common.script.ScriptManager;
import com.inductiveautomation.ignition.gateway.dataroutes.AccessControlStrategy;
import com.inductiveautomation.ignition.gateway.dataroutes.HttpMethod;
import com.inductiveautomation.ignition.gateway.dataroutes.RequestContext;
import com.inductiveautomation.ignition.gateway.dataroutes.RouteGroup;
import com.inductiveautomation.ignition.gateway.model.AbstractGatewayModuleHook;
import com.inductiveautomation.ignition.gateway.model.GatewayContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.python.core.CompileMode;
import org.python.core.CompilerFlags;
import org.python.core.Py;
import org.python.core.PyCode;
import org.python.core.PyDictionary;
import org.python.core.PyObject;
import org.python.core.PyString;
import org.python.core.PyStringMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Mosaic read-only connector as a module: mounts GET /data/mosaic-connector/{tags,read,hist,alarms}.
 * Each route runs the SAME Python endpoint file the WebDev project uses (bundled as resources), in a
 * project's gateway-scope script manager, so WebDev and module cannot drift apart. The token check is
 * in that Python (SHA-256 of X-Ignition-API-Token against data/mosaic/token.sha256). GET only, no writes.
 */
public class GatewayHook extends AbstractGatewayModuleHook {
    private static final Logger log = LoggerFactory.getLogger("MosaicConnector");
    private static final List<String> ENDPOINTS = List.of("tags", "read", "hist", "alarms");
    private static final String ENTRY = "\ndef __mosaic_entry(req):\n\ttry:\n\t\tr = doGet(req, None)\n\texcept:\n\t\timport sys\n\t\tex = sys.exc_info()[1]\n\t\treq['servletResponse'].setStatus(500)\n\t\tr = {'json': {'error': '%s: %s' % (getattr(type(ex), '__name__', 'Error'), ex)}}\n\tif r is None: return None\n\treturn system.util.jsonEncode(r.get('json'))\n";
    private GatewayContext context;
    private final Map<String, String> sources = new ConcurrentHashMap<>();
    /** compiled endpoint per (script manager identity, endpoint) */
    private final Map<String, PyObject> compiled = new ConcurrentHashMap<>();

    @Override public void setup(GatewayContext ctx) {
        this.context = ctx;
        try {
            String auth = read("_auth.py");
            for (String ep : ENDPOINTS) sources.put(ep, read(ep + ".py") + "\n" + auth + ENTRY);
        } catch (Exception e) {
            log.error("Mosaic connector: could not load endpoint sources", e);
        }
    }

    private static String read(String name) throws Exception {
        try (InputStream in = GatewayHook.class.getResourceAsStream("/ai/ugx/mosaic/connector/py/" + name)) {
            if (in == null) throw new IllegalStateException("missing resource " + name);
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    @Override public void startup(LicenseState activationState) { log.info("Mosaic connector started: GET /data/mosaic-connector/{tags,read,hist,alarms}"); }
    @Override public void shutdown() { compiled.clear(); }
    @Override public boolean isFreeModule() { return true; }
    @Override public Optional<String> getMountPathAlias() { return Optional.of("mosaic-connector"); }

    @Override public void mountRouteHandlers(RouteGroup routes) {
        for (String ep : ENDPOINTS) {
            routes.newRoute("/" + ep)
                .method(HttpMethod.GET)
                .accessControl(AccessControlStrategy.OPEN_ROUTE)   // the token check runs in the endpoint itself
                .nocache()
                .handler((req, res) -> { handle(ep, req, res); return null; })
                .mount();
        }
    }

    /** Gateway-scope script manager. system.* in gateway scope does not depend on the project; prefer a project named "mosaic". */
    private ScriptManager scriptManager() {
        var pm = context.getProjectManager();
        java.util.List<String> names = pm.getNames();
        String pick = names.contains("mosaic") ? "mosaic" : names.stream().sorted().findFirst().orElse(null);
        if (pick == null) throw new IllegalStateException("no project on this gateway to run the connector's scripts in; create any project");
        return pm.getProjectScriptManager(pick);
    }

    private void handle(String ep, RequestContext rc, HttpServletResponse res) throws Exception {
        HttpServletRequest req = rc.getRequest();
        ScriptManager sm = scriptManager();
        String key = System.identityHashCode(sm) + ":" + ep;
        PyObject fn = compiled.computeIfAbsent(key, k -> {
            // One private namespace per endpoint used as BOTH globals and locals, so the endpoint's
            // functions (doGet, _authed, ...) see each other. sm.runCode puts the definitions in locals
            // while their globals stay the script manager's -> "global name 'doGet' is not defined".
            PyStringMap ns = sm.createLocalsMap();   // carries system.* and the standard libraries
            PyCode code = Py.compile_flags(sources.get(ep), "mosaic-connector/" + ep, CompileMode.exec, new CompilerFlags());
            Py.runCode(code, ns, ns);
            return ns.__finditem__("__mosaic_entry");
        });
        PyDictionary params = new PyDictionary();
        for (Map.Entry<String, String[]> p : req.getParameterMap().entrySet())
            if (p.getValue().length > 0) params.__setitem__(new PyString(p.getKey()), Py.newUnicode(p.getValue()[0]));
        PyDictionary headers = new PyDictionary();
        Enumeration<String> hn = req.getHeaderNames();
        while (hn.hasMoreElements()) { String h = hn.nextElement(); headers.__setitem__(new PyString(h), Py.newUnicode(req.getHeader(h))); }
        PyDictionary request = new PyDictionary();
        request.__setitem__("params", params);
        request.__setitem__("headers", headers);
        request.__setitem__("servletResponse", Py.java2py(res));
        request.__setitem__("data", Py.None);
        PyObject out = sm.runFunction(fn, request);
        res.setContentType("application/json;charset=UTF-8");
        if (out == null || out == Py.None) { res.setStatus(500); res.getWriter().write("{\"error\":\"endpoint returned nothing\"}"); return; }
        res.getWriter().write(out.toString());
    }
}
