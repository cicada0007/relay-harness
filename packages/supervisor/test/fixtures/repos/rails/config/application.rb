require_relative "boot"
require "rails/all"

module Fixture
  class Application < Rails::Application
    config.load_defaults 7.2
  end
end
