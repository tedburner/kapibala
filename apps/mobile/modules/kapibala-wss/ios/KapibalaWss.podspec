Pod::Spec.new do |s|
  s.name = 'KapibalaWss'
  s.version = '1.0.0'
  s.summary = 'Kapibala mobile WSS transport'
  s.license = 'MIT'
  s.author = 'Kapibala'
  s.homepage = 'https://github.com/tedburner/kapibala'
  s.source = { git: 'https://github.com/tedburner/kapibala.git' }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
