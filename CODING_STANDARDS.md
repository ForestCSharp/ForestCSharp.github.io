# Coding Standards

These standards apply to all C++ (`src/`) and Slang (`data/shaders/`) code in MechaGame.

## 1. No Braceless Control Statements or Blocks

Every `if`, `else`, `for`, `while`, and `do` statement **must** wrap its body in braces, even when the body is a single statement or an early `return` / `continue` / `break`.

Chained `else if` branches stay flat (`else if (condition)` followed by a braced block).

**Avoid:**
```cpp
if (!allow_keyboard) return;
if (input.key_down['W']) move_direction += forward_dir;
for (uint32_t index = 0; index < count; ++index)
  process(index);
```

**Prefer:**
```cpp
if (!allow_keyboard)
{
  return;
}

if (input.key_down['W'])
{
  move_direction += forward_dir;
}

for (uint32_t index = 0; index < count; ++index)
{
  process(index);
}
```

## 2. Opening Braces on Their Own Line (Allman Style)

Place opening braces `{` on a new line aligned with the controlling header for:
- Functions and methods
- `class`, `struct`, `enum`, and `namespace` declarations
- Control statements (`if`, `else`, `for`, `while`, `do`, `switch`)
- Standalone lexical blocks and lambda bodies
- Slang `struct`, constant buffer, and shader entry-point blocks

Single-line C++ brace-initialization expressions (e.g., `Vec3 offset{0.0f, 0.0f, 0.0f};`, `Input input{};`, `return {x, y, z};`) remain inline because they are value initializers rather than code blocks. Multi-line aggregate or designated initializers place the opening `{` on its own line.

**Avoid:**
```cpp
class Camera {
public:
  void update(const Input& input, float delta_time) {
    if (looking) {
      ...
    } else {
      ...
    }
  }
};
```

**Prefer:**
```cpp
class Camera
{
public:
  void update(const Input& input, float delta_time)
  {
    if (looking)
    {
      ...
    }
    else
    {
      ...
    }
  }
};
```

## 3. Descriptive Variable Names

Code is read by humans far more often than it is written. Prefer clear, descriptive variable and parameter names over terse abbreviations or mathematical notation in both C++ and Slang.

- Avoid single-letter variables and math shorthand such as `N`, `V`, `L`, `H`, `F`, `D`, `G`, `a`, `a2`, `f`, `f0`, `p`, `q`, `r`, `d`, `t`, `u`, `v`, `w`, `i`, `j`, `k`, `dt`, `NoV`, `NoL`, `NoH`, `VoH`, `e1`, `e2`, `v0`, `pc`.
- Spell out what the value represents in context: `shading_normal`, `geometric_normal`, `view_dir`, `light_dir`, `half_vector`, `fresnel`, `normal_dot_view`, `normal_dot_light`, `normal_dot_half`, `view_dot_half`, `alpha_roughness`, `alpha_squared`, `base_reflectance`, `delta_time`, `mouse_delta`, `focal_length`, `projection_matrix`, `edge_01`, `edge_02`, `vertex_0`, `push_constants`.
- Give loop counters meaningful names (`vertex_index`, `mesh_index`, `pass_index`, `mip_level`, `slice_index`, `offset_x`, `offset_y`) instead of `i`, `j`, `k`, `x`, `y`.
- Built-in vector component accessors (`.x`, `.y`, `.z`, `.w`, `.rgb`, `.xy`) are unaffected.

## 4. Naming Conventions: `TypeName` and `variable_name`

- **Types use `PascalCase` (`TypeName`)**: all `class`, `struct`, `enum`, `enum class`, type alias (`using`), and template type parameter names (e.g., `MechController`, `GpuScene`, `WorldSector`, `WeaponSlot`). External/built-in language, graphics API, and Slang types (such as `float3`, `uint32_t`, `Vec3`) keep their library names.
- **Variables use `snake_case` (`variable_name`)**: all local variables, function parameters, struct fields, class member variables (with `m_` prefix for private members, e.g. `m_command_buffer`), compile-time/const variables (e.g. `k_max_textures` or `pi`), and Slang uniforms, stage inputs/outputs, group-shared variables, and push-constant/buffer members.
- Preprocessor `#define` macros remain `SCREAMING_SNAKE_CASE`.

**Avoid (Slang):**
```hlsl
float3 evalBRDF(float3 N, float3 V, float3 L, float3 albedo, float roughness, float metallic) {
  float3 H = normalize(V + L);
  float NoV = clamp(dot(N, V), 1e-4, 1.0);
  float NoL = clamp(dot(N, L), 0.0, 1.0);
  float a = max(roughness * roughness, 0.002);
  float3 f0 = lerp(float3(0.04, 0.04, 0.04), albedo, metallic);
  float3 F = eval_fresnel_schlick(f0, clamp(dot(V, H), 0.0, 1.0));
  ...
}
```

**Prefer (Slang):**
```hlsl
static const float k_min_dot_product = 1e-4;
static const float k_min_roughness_alpha = 0.002;
static const float k_dielectric_f0 = 0.04;

float3 eval_brdf(float3 normal, float3 view_dir, float3 light_dir, float3 albedo, float roughness, float metallic)
{
  float3 half_vector = normalize(view_dir + light_dir);
  float normal_dot_view = clamp(dot(normal, view_dir), k_min_dot_product, 1.0);
  float normal_dot_light = clamp(dot(normal, light_dir), 0.0, 1.0);
  float alpha_roughness = max(roughness * roughness, k_min_roughness_alpha);
  float3 base_reflectance = lerp(float3(k_dielectric_f0), albedo, metallic);
  float3 fresnel = eval_fresnel_schlick(base_reflectance, clamp(dot(view_dir, half_vector), 0.0, 1.0));
  ...
}
```

## 5. Avoid Magic Numbers

Do not embed unexplained numeric literals directly in gameplay logic, physics, animation timing, UI layout, or shader math. Give meaningful numbers a descriptive named constant (`constexpr` / `static constexpr` in C++, `static const` in Slang) using the `k_snake_case` convention, with units in the name when helpful (e.g., `_seconds`, `_meters`, `_degrees`, `_pixels`).

- Prefer data-driven structs, lookup tables, or JSON world/asset data over scattering per-mech, per-weapon, or per-level constants across code.
- Trivial, self-evident literals such as `0`, `1`, `-1`, `0.5f` for halving/midpoints, `2.0f` for doubling, or standard mathematical identities do not need named constants.
- Never repeat the same literal across multiple files or calculations; define it once in a shared constant or header so tuning stays consistent.

**Avoid:**
```cpp
if (hold_time >= 0.35f && energy >= 18.0f)
{
  velocity += forward_dir * 42.0f;
  energy -= 18.0f;
  cooldown = 0.65f;
}
```

**Prefer:**
```cpp
static constexpr float k_charge_threshold_seconds = 0.35f;
static constexpr float k_evade_energy_cost = 18.0f;
static constexpr float k_evade_impulse_speed = 42.0f;
static constexpr float k_evade_cooldown_seconds = 0.65f;

if (hold_time >= k_charge_threshold_seconds && energy >= k_evade_energy_cost)
{
  velocity += forward_dir * k_evade_impulse_speed;
  energy -= k_evade_energy_cost;
  cooldown = k_evade_cooldown_seconds;
}
```

## 6. No Comments — Self-Documenting Code

Do not leave comments (`//` or `/* ... */`) in C++ (`src/`) or Slang (`data/shaders/`) source files. Comments drift out of date, add visual clutter, and often paper over unclear structure or unhandled invariants.

- **Make intent clear through structure and naming**: use descriptive function names, variable names, named constants with units (e.g., `k_jump_toe_off_seconds`, `k_camera_near_plane_meters`), enums, and small focused helper functions instead of explanatory comments.
- **Handle caveats in code**: if a constraint, ordering requirement, or edge case would otherwise need a warning comment, enforce it directly with a guard, `static_assert`, type boundary, or explicit helper function rather than documenting it in prose.

**Avoid:**
```cpp
// Must stay >= 0.05 to avoid divide-by-zero when horizon is flat; 3x3 shadow tap spread
float inv_sun_z = 1.0f / std::max(sun.z, 0.05f);
```

**Prefer:**
```cpp
static constexpr float k_min_sun_elevation_sin = 0.05f;
const float clamped_sun_elevation_sin = std::max(sun_direction.z, k_min_sun_elevation_sin);
const float inv_sun_elevation_sin = 1.0f / clamped_sun_elevation_sin;
```
