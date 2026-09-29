#!/usr/bin/env bash
# Shared by build.sh (Docker) and build-remote.sh (Kubernetes).

# Prints the export template directory name Godot's resolver uses for the source
# checkout in ${build_source_dir}: its VERSION_FULL_CONFIG, read from version.py.
default_template_version() {
  local version_file="${build_source_dir}/version.py"
  local major minor patch status number

  if [ -f "${version_file}" ]; then
    major="$(awk -F= '/^major[[:space:]]*=/ { gsub(/[[:space:]]/, "", $2); print $2; exit }' "${version_file}")"
    minor="$(awk -F= '/^minor[[:space:]]*=/ { gsub(/[[:space:]]/, "", $2); print $2; exit }' "${version_file}")"
    patch="$(awk -F= '/^patch[[:space:]]*=/ { gsub(/[[:space:]]/, "", $2); print $2; exit }' "${version_file}")"
    status="$(awk -F= '/^status[[:space:]]*=/ { gsub(/['\''[:space:]]/, "", $2); print $2; exit }' "${version_file}")"

    if [ -n "${major}" ] && [ -n "${minor}" ] && [ -n "${status}" ]; then
      status="${status//\"/}"
      # Godot's VERSION_FULL_CONFIG (the export template directory name) includes
      # the patch number only when it is non-zero: 4.7.dev, but 4.7.2.stable.
      number="${major}.${minor}"
      if [ -n "${patch}" ] && [ "${patch}" != "0" ]; then
        number="${number}.${patch}"
      fi
      printf '%s.%s\n' "${number}" "${status}"
      return
    fi
  fi

  printf '%s\n' "4.7.dev"
}
