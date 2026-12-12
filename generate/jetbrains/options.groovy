// Run by the IDE's own `ideScript` starter, in a throwaway profile. Writes SCHEMA_OUTPUT as JSON: every
// @State component of the IDE and the options its state class serialises to, as XmlSerializer itself sees them.
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.openapi.application.PathManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.serialization.MutableAccessor
import com.intellij.util.xmlb.XmlSerializerUtil
import com.intellij.util.xmlb.annotations.Attribute
import com.intellij.util.xmlb.annotations.OptionTag
import com.google.gson.Gson
import java.lang.reflect.ParameterizedType

def loaders = (PluginManagerCore.getPluginSet().getEnabledModules().collect { it.getPluginClassLoader() } +
  PluginManagerCore.getLoadedPlugins().collect { it.getPluginClassLoader() }).findAll { it != null }.unique()
def load = { String name -> for (loader in loaders) { try { return Class.forName(name, false, loader) } catch (Throwable ignored) {} }; null }

// The classes that mention @State, which generate.cjs found in the jars.
def names = new File(System.getenv("SCHEMA_CLASSES")).readLines()

// The T of PersistentStateComponent<T>.
def stateType
stateType = { Class type, Map bound ->
  for (parent in ([type.genericSuperclass] + (type.genericInterfaces as List)).findAll { it != null }) {
    def raw = parent instanceof ParameterizedType ? parent.rawType : parent
    def arguments = parent instanceof ParameterizedType ? parent.actualTypeArguments.collect { bound.containsKey(it) ? bound[it] : it } : []
    if (raw.name.endsWith("PersistentStateComponent") && arguments) return arguments[0] instanceof Class ? arguments[0] : null
    if (raw == Object) continue
    def found = stateType(raw, arguments ? [raw.typeParameters as List, arguments].transpose().collectEntries() : [:])
    if (found) return found
  }
  null
}

def schemaOf = { Class type ->
  if (type == boolean || type == Boolean) return [type: "boolean"]
  if ([int, long, short, byte, Integer, Long, Short, Byte].contains(type)) return [type: "integer"]
  if ([float, double, Float, Double].contains(type)) return [type: "number"]
  if (type == String) return [type: "string"]
  if (type.isEnum()) return [type: "string", enum: type.enumConstants.collect { it.name() }]
  if (type.isArray() || Collection.isAssignableFrom(type)) return [type: "array"]
  [:]
}
def deprecated = { element -> element.getAnnotation(Deprecated) != null }
def personal = [System.getProperty("user.home"), System.getProperty("user.name"), System.getProperty("java.io.tmpdir"), PathManager.homePath]

def components = []
for (name in names) {
  try {
    def type = load(name)
    def state = type?.getAnnotation(State)
    if (state == null || !PersistentStateComponent.isAssignableFrom(type)) continue
    def bean = stateType(type, [:])
    if (bean == null || bean.name == "org.jdom.Element") continue
    // A fresh state object holds the declared defaults, independent of this machine's settings.
    def defaults = null
    try { def constructor = bean.getDeclaredConstructor(); constructor.accessible = true; defaults = constructor.newInstance() } catch (Throwable ignored) {}
    def options = [:]
    for (MutableAccessor accessor in XmlSerializerUtil.getAccessors(bean)) {
      def tag = accessor.getAnnotation(OptionTag) ?: accessor.getAnnotation(Attribute)
      def option = schemaOf(accessor.valueClass)
      if (deprecated(accessor)) option.deprecated = true
      try {
        def value = defaults == null ? null : accessor.read(defaults)
        if (value instanceof Enum) option.default = value.name()
        else if (value instanceof Boolean || value instanceof Number) option.default = value
        else if (value instanceof String && !personal.any { it && value.contains(it) }) option.default = value
      } catch (Throwable ignored) {}
      options[tag?.value() ?: accessor.name] = option
    }
    if (options) components << [component: state.name(), files: state.storages().collect { it.value() ?: it.file() }.findAll(),
      deprecated: deprecated(type), options: options]
  } catch (Throwable ignored) {}
}
new File(System.getenv("SCHEMA_OUTPUT")).text = new Gson().toJson(components)
