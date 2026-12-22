A minimal Rails app for the brakeman plugin samples.

There is no Gemfile on purpose: HAR would treat the fixture as a Ruby project
and run bundle install at launch. Brakeman reads the Rails version, and the stage
the Brakeman version, from Gemfile.lock.
