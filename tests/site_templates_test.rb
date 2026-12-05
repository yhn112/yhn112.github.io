# frozen_string_literal: true

# Render individual overrides with Liquid; this does not build or serve the site.
require "jekyll"
require "al_folio_core"
require "al_analytics"
require "json"
require "yaml"

ROOT = File.expand_path("..", __dir__)
CONFIG = YAML.safe_load_file(File.join(ROOT, "_config.yml"))
DATA = %w[socials citations venues cv coauthors].to_h do |name|
  [name, YAML.safe_load_file(File.join(ROOT, "_data", "#{name}.yml"))]
end
AUTHOR_NAME = [CONFIG["first_name"], CONFIG["middle_name"], CONFIG["last_name"]]
  .compact
  .map { |part| part.to_s.strip }
  .reject(&:empty?)
  .join(" ")
SITE_URL = "#{CONFIG.fetch('url').chomp('/')}#{CONFIG['baseurl'].to_s.chomp('/')}"

SiteContext = Struct.new(:config, :filter_cache, :source, keyword_init: true) do
  def find_converter_instance(_klass)
    @markdown ||= Jekyll::Converters::Markdown.new(config)
  end
end

def front_matter(path)
  content = File.read(File.join(ROOT, path))
  match = content.match(/\A---\n(.*?)\n---\n/m)
  raise "Missing front matter in #{path}" unless match

  YAML.safe_load(match[1]) || {}
end

def render_override(path, page: {}, extra: {}, config: {})
  values = CONFIG.merge("data" => DATA).merge(config)
  site = SiteContext.new(config: values, filter_cache: {}, source: ROOT)
  template = File.read(File.join(ROOT, path)).sub(/\A---\n.*?\n---\n/m, "")
  Liquid::Template.parse(template, error_mode: :strict).render!(
    { "site" => values, "page" => page, "jekyll" => { "environment" => "production" } }.merge(extra),
    registers: { site: site }
  )
end

def check(name)
  yield
  puts "PASS: #{name}"
end

def assert(condition, message)
  raise message unless condition
end

["/", "/cv/", "/publications/", "/privacy/"].each do |url|
  check("JSON-LD escapes descriptions and titles on #{url}") do
    description = "Research \"notes\"\nwith a second line and a backslash \\."
    title = "A \"quoted\" title"
    html = render_override("_includes/metadata.liquid", page: { "url" => url, "title" => title, "description" => description })
    json = html.match(%r{<script type="application/ld\+json">(.*?)</script>}m)[1]
    schema = JSON.parse(json)
    assert(schema["description"] == description, "Description changed or is invalid JSON")
    assert(schema["headline"] == (url == "/" ? AUTHOR_NAME : title), "Unexpected headline")
    assert(schema["url"] == "#{SITE_URL}#{url}", "Canonical URL does not match site.url")
  end
end

check("Homepage JSON-LD is a ProfilePage about a Person derived from config and CV") do
  about_page = front_matter("_pages/about.md")
  profile_image = about_page.dig("profile", "image")
  assert(profile_image && !profile_image.empty?, "Profile image is missing from _pages/about.md")

  html = render_override("_includes/metadata.liquid", page: about_page.merge("url" => "/"))
  schema = JSON.parse(html.match(%r{<script type="application/ld\+json">(.*?)</script>}m)[1])
  person = schema.fetch("mainEntity")

  cv_sections = DATA.dig("cv", "cv", "sections") || {}
  expected_works_for = Array(cv_sections["Experience"])
    .select { |job| job["end_date"].to_s == "present" }
    .map do |job|
      org = { "@type" => "Organization", "name" => job.fetch("company") }
      org["url"] = job["url"] if job["url"]
      org
    end
  expected_affiliations = Array(CONFIG["affiliations"]).map do |organization|
    org = { "@type" => "Organization", "name" => organization.fetch("name") }
    org["url"] = organization["url"] if organization["url"]
    org
  end
  expected_alumni_of = Array(cv_sections["Education"])
    .map { |entry| entry.fetch("institution") }
    .uniq
    .map do |institution|
      entry = cv_sections["Education"].find { |item| item["institution"] == institution }
      org = { "@type" => "EducationalOrganization", "name" => institution }
      org["url"] = entry["url"] if entry["url"]
      org
    end
  scholar_id = DATA.dig("socials", "scholar_userid")
  assert(scholar_id && !scholar_id.empty?, "scholar_userid is missing from _data/socials.yml")

  assert(schema["@type"] == "ProfilePage" && person["@type"] == "Person", "Homepage is not a ProfilePage about a Person")
  assert(person["name"] == AUTHOR_NAME, "Person name does not match _config.yml")
  assert(person["alternateName"] == CONFIG["alternate_names"], "Alternate names do not match _config.yml")
  assert(person["jobTitle"] == DATA.dig("cv", "cv", "label"), "Job title does not match _data/cv.yml")
  assert(person["worksFor"] == expected_works_for, "Current employers do not match _data/cv.yml")
  assert(person["affiliation"] == expected_affiliations, "Affiliations do not match _config.yml")
  assert(person["alumniOf"] == expected_alumni_of, "Education entries do not match deduplicated _data/cv.yml")
  assert(person["image"] == "#{SITE_URL}/assets/img/#{profile_image}", "Profile image URL does not match _pages/about.md")
  assert(
    person["sameAs"].include?("https://scholar.google.com/citations?user=#{scholar_id}"),
    "Scholar profile from _data/socials.yml is missing from sameAs"
  )
  if (telegram = DATA.dig("socials", "telegram_username")) && !telegram.to_s.empty?
    assert(person["sameAs"].include?("https://t.me/#{telegram}"), "Telegram link should use t.me")
  end
  if (x_handle = DATA.dig("socials", "x_username")) && !x_handle.to_s.empty?
    assert(person["sameAs"].include?("https://x.com/#{x_handle}"), "X link should use x.com")
  end
  assert(person["sameAs"].none? { |link| link.to_s.start_with?("mailto:") }, "Email should not appear in sameAs")
  assert(!schema["description"].end_with?("\n"), "Homepage description should not end with a newline")
  expected_card = CONFIG["og_image"] || about_page["og_image"] ? "summary_large_image" : "summary"
  assert(html.include?(%(name="twitter:card" content="#{expected_card}")), "Unexpected Twitter card type")
end

check("Google and Yandex load once without a consent gate") do
  google_id = CONFIG["google_analytics"] || CONFIG.dig("analytics", "google")
  yandex_id = CONFIG["yandex_metrika"]
  assert(google_id && !google_id.to_s.empty?, "Google Analytics ID is missing from _config.yml")
  assert(yandex_id && !yandex_id.to_s.empty?, "Yandex.Metrika ID is missing from _config.yml")

  html = render_override("_includes/plugins/al_analytics_scripts.liquid")
  assert(html.scan("googletagmanager.com/gtag/js?id=#{google_id}").size == 1, "Google counter missing or duplicated")
  assert(html.scan("/assets/js/yandex-metrika-setup.js").size == 1, "Yandex counter missing or duplicated")
  assert(html.scan("mc.yandex.ru/watch/#{yandex_id}").size == 1, "Yandex noscript counter missing or duplicated")
  assert(!html.include?('type="text/plain"'), "Analytics unexpectedly requires consent")
end

check("Disabled analytics providers emit no scripts") do
  html = render_override("_includes/plugins/al_analytics_scripts.liquid", config: { "enable_google_analytics" => false, "enable_yandex_metrika" => false })
  assert(!html.include?("<script"), "Disabled analytics still emits scripts")
end

check("CV PDF keeps its URL, accessible name, and sequential headings") do
  cv_page = front_matter("_pages/cv.md")
  cv_pdf = cv_page.fetch("cv_pdf")
  cv_name = DATA.dig("cv", "cv", "name")
  assert(cv_name && !cv_name.empty?, "CV name is missing from _data/cv.yml")

  html = render_override(
    "_includes/cv/render.liquid",
    page: cv_page,
    config: {
      "data" => {
        "cv" => {
          "cv" => {
            "name" => cv_name,
            "location" => "Example City",
            "website" => "https://example.org",
            "sections" => {},
          },
        },
      },
    }
  )
  assert(html.include?('aria-label="Download CV as PDF"'), "PDF download has no accessible name")
  assert(html.include?(%(href="#{cv_pdf}")), "PDF URL does not match _pages/cv.md")
  assert(html.include?(cv_name), "RenderCV content is missing")
  assert(html.include?("Example City"), "CV location is missing")
  assert(html.include?("https://example.org"), "CV website is missing")
  levels = html.scan(/<h([1-6])\b/).flatten.map(&:to_i)
  assert(levels == [1, 2], "CV section headings skip a level: #{levels.inspect}")

  {
    "_includes/cv/experience.liquid" => [{ "position" => "Role", "company" => "Org", "start_date" => "2024" }],
    "_includes/cv/education.liquid" => [{ "degree" => "MSc", "institution" => "School", "start_date" => "2022", "highlights" => ["Honors"] }],
    "_includes/cv/awards.liquid" => [{ "title" => "Award", "date" => "2024" }],
  }.each do |template, entries|
    section_html = render_override(template, extra: { "entries" => entries })
    section_levels = section_html.scan(/<h([1-6])\b/).flatten.map(&:to_i)
    assert(section_levels == [3], "#{template} should render h3 entry headings, got #{section_levels.inspect}")
    assert(section_html.include?("data-toc-skip"), "#{template} entry headings must be skipped by tocbot")
    if template == "_includes/cv/education.liquid"
      assert(section_html.include?("MSc"), "Education degree is missing")
      assert(section_html.include?("Honors"), "Education highlights are missing")
    end
  end

  skills_html = render_override(
    "_includes/cv/skills.liquid",
    extra: { "entries" => [{ "label" => "Systems", "details" => "Linux, Git" }] }
  )
  assert(skills_html.include?("Systems:"), "Skills label is missing")
  assert(skills_html.include?("Linux, Git"), "Skills details are missing")
end

check("Publication badges use the committed citation cache, HTTPS arXiv links, and accented coauthor matching") do
  key, paper = DATA.fetch("citations").fetch("papers").find { |_, cached| cached["citations"].to_i > 0 }
  assert(paper, "Citation cache has no paper with a positive citation count")
  entry = {
    "key" => "cached-paper",
    "title" => paper.fetch("title"),
    "author_array" => [{ "first" => "Ada", "last" => "Müller" }],
    "arxiv" => "2110.03313",
    "google_scholar_id" => key.split(":").last,
    "bibtex" => "@article{cached-paper}",
  }
  synthetic_coauthors = { "muller" => [{ "firstname" => ["Ada"], "url" => "https://example.org/muller" }] }
  html = render_override(
    "_layouts/bib.liquid",
    extra: { "entry" => entry },
    config: { "data" => DATA.merge("coauthors" => synthetic_coauthors) }
  )
  assert(html.include?("#{paper.fetch('citations')} Google Scholar citations"), "Cached citation count was not rendered")
  assert(html.include?('href="https://arxiv.org/abs/2110.03313"'), "arXiv link should use HTTPS")
  assert(html.include?('href="https://example.org/muller"'), "Accented coauthor key should resolve via remove_accents")
end

check("Venue text meets WCAG AA contrast") do
  luminance = lambda do |hex|
    rgb = hex.delete_prefix("#").scan(/../).map { |value| value.to_i(16) / 255.0 }
    rgb.zip([0.2126, 0.7152, 0.0722]).sum do |value, weight|
      weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055)**2.4)
    end
  end
  DATA.fetch("venues").each do |name, venue|
    low, high = [luminance.call(venue.fetch("color")), luminance.call(venue.fetch("text_color", "#ffffff"))].sort
    assert((high + 0.05) / (low + 0.05) >= 4.5, "Insufficient venue contrast: #{name}")
  end
end
